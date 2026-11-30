(() => {
  'use strict';

  const BOARD_POLL_MS = 2200;
  const BOARD_POLL_WHILE_THREAD_OPEN_MS = 10_000;
  const CHAT_POLL_MS = 1200;
  const EXPECTED_SERVER_API_REVISION = 20;
  const LEGACY_TOPIC_ID_RE = /^legacy(?:-[a-z0-9]+)*$/i;
  const SAFE_CODEX_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
  function isValidConversationIdFormat(raw) {
    const s = String(raw || '').trim();
    return Boolean(s && s.length <= 200 && !/[\r\n\t\s]/.test(s));
  }
  function normalizeValidConversationId(raw) {
    const s = String(raw || '').trim();
    return isValidConversationIdFormat(s) ? s : '';
  }
  const THREAD_HISTORY_PAGE_SIZE = 40;
  const ARCHIVED_PAGE_SIZE = 40;
  const EXTERNAL_CODEX_PAGE_SIZE = 40;
  const EXTERNAL_CODEX_REFRESH_DEBOUNCE_MS = 800;
  const REL_TIME_REFRESH_MIN_MS = 15_000;
  const LIVE_DURATION_TICK_MS = 1000;
  const EXPANDED_USER_MSG_MAX = 200;
  const MAX_DECISION_CUSTOM_MESSAGE_LEN = 2000;
  const REQUIRED_UPDATE_CAPABILITIES = ['update_status', 'update_check', 'update_apply'];
  const HOST_MAIN_WINDOW_COMMAND_NAMES = new Set([
    'compact',
    'goal',
    'schedule',
    'browser',
    'plan',
    'grill-me',
    'teamwork',
    'learn',
    'boost',
  ]);
  const API_READ_TIMEOUT_MS = 10_000;
  const API_WRITE_TIMEOUT_MS = 12_000;
  const API_UPDATE_TIMEOUT_MS = 30_000;
  const HOST_META_TIMEOUT_MS = 2000;
  const WORKSPACE_URIS_TIMEOUT_MS = 3500;
  const SETTINGS_AUTO_REFRESH_MIN_MS = 10_000;
  const params = new URLSearchParams(location.search);
  let lastSdkConvId = '';
  let eventHostConvId = '';
  const readRawSidecarConvId = () =>
    normalizeValidConversationId(
      (window.sidecar &&
        (window.sidecar.conversationId || window.sidecar.activeConversationId)) ||
        '',
    );
  const readParamConvId = () => normalizeValidConversationId(params.get('conversationId') || '');
  const getLiveHostConvId = () => {
    const sdkId = readRawSidecarConvId();
    if (sdkId && sdkId !== lastSdkConvId) {
      lastSdkConvId = sdkId;
      eventHostConvId = '';
    }
    return normalizeValidConversationId(eventHostConvId || sdkId || '');
  };
  const getHostConvId = () => getLiveHostConvId() || readParamConvId();
  const doFetch = (window.sidecar && window.sidecar.fetch) || fetch;

  // ---------- Global App-Controlled Localization (en / zh-CN / zh-TW) ----------
  const I18N = {
    en: {
      panelTitle: 'APT',
      liveOk: 'Live',
      liveStale: 'Reconnecting',
      liveTipOk: 'Updates automatically',
      liveTipStale: 'Reconnecting to sidecar…',
      tabThreads: 'Threads',
      tabLibrary: 'Library',
      tabArchived: 'Archived',
      newBtn: 'New',
      drawerTitle: 'New background thread',
      closeTip: 'Close',
      bindBtn: 'Bind Coordinator',
      boundToast: 'Coordinator bound',
      coordCalmBtn: 'Coordinator',
      coordJumpBtn: '← Coordinator',
      coordJumpTip: 'Switch main window back to Coordinator session',
      coordCardOpen: 'Open Coordinator ↗',
      coordCardBack: '← Back to Coordinator',
      coordSwitchBtn: 'Switch',
      coordSwitchThisBtn: 'Switch to This',
      coordSwitchTip: 'Switch or rebind Project Coordinator session',
      coordSwitchThisTip: 'Set current main window session as the new Project Coordinator',
      rebindModalTitle: 'Switch Project Coordinator',
      rebindModalOldLabel: 'Current Coordinator',
      rebindModalNewLabel: 'New Coordinator',
      rebindModalUnselected: 'Select or enter session ID',
      rebindModalSelectLabel: 'Available project sessions',
      rebindModalSelectPlaceholder: 'Select an existing session in this project…',
      rebindModalSelectManual: 'Enter conversation ID manually…',
      rebindModalInputLabel: 'Target conversation ID',
      rebindModalInputPh: 'Paste target conversation UUID…',
      rebindModalCurrentTag: 'Current window',
      rebindModalRetiredTag: 'Retired',
      rebindModalHostHint: 'Prefilled with the current main window session for one-click switching.',
      rebindModalOnOldCoordHint:
        'The main window is currently on the existing Coordinator. Click "Create New Coordinator & Switch" below for a fresh Coordinator, or open another chat in the main window and select it here.',
      rebindModalOnWorkerHint:
        'The main window is currently viewing a Worker Thread, which cannot be bound as Coordinator. Create a new Coordinator session below or select another project session.',
      rebindModalNoHostHint:
        'Click "Create New Coordinator & Switch" below to start a fresh Coordinator, or select a project session / paste its conversation UUID.',
      rebindCreateBoxTitle: 'Quick Action: New Coordinator Session',
      rebindCreateBoxDesc:
        'Creates a new session in this project, migrates active threads, and switches the main window to it.',
      rebindCreateBtn: '+ Create New Coordinator & Switch',
      rebindCreateWorking: 'Creating & Switching…',
      rebindCreateSuccessToast: (n) =>
        n > 0
          ? `Created new Coordinator & switched (${n} active ${n === 1 ? 'thread' : 'threads'} migrated)`
          : 'Created new Coordinator & switched',
      rebindCreateErrToast: 'Failed to create and switch Coordinator',
      rebindCreateUnsupportedErr:
        'Sidecar backend is outdated; reload the panel to use one-click create & switch.',
      rebindCandidatesLoading: 'Loading available project sessions…',
      rebindCandidatesEmptyWithCreate:
        'No other non-worker sessions found in this project. Click "Create New Coordinator & Switch" above, or start a new chat in the main window and click "Switch to This".',
      rebindCandidatesEmptyLegacy:
        'No other non-worker sessions found in this project. Start a new chat in the main window and click "Switch to This", or paste a target conversation UUID below.',
      rebindModalMigratePill: (n) =>
        n > 0
          ? `Migrates ${n} active ${n === 1 ? 'thread' : 'threads'}`
          : 'No active threads to migrate',
      rebindModalNotice:
        'Active unarchived threads in this project will route completion callbacks to the new Coordinator. The previous Coordinator will be marked retired; archived threads and other projects remain untouched.',
      rebindModalConfirm: 'Confirm Switch',
      rebindModalSwitching: 'Switching…',
      rebindErrEmpty: 'Enter or select a target conversation ID.',
      rebindErrInvalidFormat:
        'Invalid conversation ID: spaces or whitespace are not allowed (max 200 chars). Do not enter a session title; use Create New above, pick from the list, or paste a pure UUID.',
      rebindErrSame: 'Target conversation is already the active Coordinator.',
      rebindErrWorker: 'Cannot bind a Worker Thread as the Project Coordinator.',
      rebindErrToast: 'Failed to switch Coordinator',
      rebindSuccessToast: (n) =>
        n > 0
          ? `Coordinator switched (${n} active ${n === 1 ? 'thread' : 'threads'} migrated)`
          : 'Coordinator switched',
      switchedCoordToast: 'Switched to Coordinator',
      kickerCoord: 'COORDINATOR',
      kickerProject: 'PROJECT',
      defaultProjTitle: 'Current Project',
      triageStats: {
        waiting: 'waiting on you',
        working: 'running',
        idle: 'ready',
        empty: 'No active threads yet',
        joinSep: ', ',
      },
      triageSummary: (w, r, i) => {
        const parts = [];
        if (w > 0) parts.push(`${w} waiting on you`);
        if (r > 0) parts.push(`${r} running`);
        if (i > 0) parts.push(`${i} ready`);
        return parts.length ? parts.join(', ') : 'No active threads yet';
      },
      sortPriority: 'Status',
      sortRecent: 'Recent',
      cardRunning: 'Running',
      secThreads: 'Threads',
      threadsToggleTip: 'Expand or collapse threads',
      threadsToggleAria: (n) => `Threads (${n}), expand or collapse`,
      stRunning: 'running',
      stConfirm: 'needs input',
      stReview: 'review',
      stReady: 'ready',
      nowLabel: 'Now',
      waitLabel: 'Waiting',
      statusLabel: 'Status',
      foldTip: 'Expand or collapse steps',
      tasksHdrHtml: (done, total) =>
        `<b>${done} of ${total}</b> ${total === 1 ? 'thread' : 'threads'} ready`,
      waitingChip: (n) => `${n} waiting`,
      subheadWaiting: (n) => `WAITING ON YOU ${n}`,
      subheadCompleted: (n) => `COMPLETED ${n}`,
      subheadRecent: (n) => `RECENT ${n}`,
      subheadArchived: (n) => `ARCHIVED ${n}`,
      subWaitingConfirm: 'Needs your confirmation',
      subWaitingReview: 'Completed, ready for your review',
      subWaitingReviewPrimary: 'Completed',
      subWaitingReviewAction: 'ready for your review',
      inlineMetaJoinSep: ', ',
      subWorkingDefault: 'Working on task…',
      subSyncedCoord: 'Synced to coordinator',
      subIdleReady: 'Ready',
      subCommits: (n) => `+${n} commit${n === 1 ? '' : 's'}`,
      subDirty: (n) => `${n} modified`,
      toolVerb: {
        read: 'Reading',
        edit: 'Editing',
        cmd: 'Running',
        search: 'Searching',
        mcp: 'Calling',
        focus: '',
        other: 'Using',
      },
      traceVerb: {
        analyzing: 'Analyzing',
        analyzed: 'Analyzed',
        editing: 'Editing',
        edited: 'Edited',
        runningCmd: 'Running',
        ranCmd: 'Ran',
        searching: 'Searching',
        searched: 'Searched',
        calling: 'Calling',
        called: 'Called',
        using: 'Using',
        used: 'Used',
      },
      fmtDuration: (m, s) => (m > 0 ? (s > 0 ? `${m}m ${s}s` : `${m}m`) : `${s}s`),
      workedFor: (dur) => `Worked for ${dur}`,
      thoughtFor: (dur) => `Thought for ${dur}`,
      stepsUnit: (n) => `${n} step${n === 1 ? '' : 's'}`,
      actMarkReadTip: 'Mark as reviewed',
      markedReadToast: 'Marked as reviewed',
      actOpenNative: 'Open',
      actPopoutMain: 'Open ↗',
      actPreview: 'Preview',
      actFolder: 'Folder',
      actCopyPath: 'Copy path',
      actOpenThread: 'Open',
      actArchive: 'Archive',
      actCleanWt: 'Clean worktree',
      actCleanWtTip: 'Remove leftover Git worktree & merged branch',
      copiedPath: 'Path copied',
      copiedCode: 'Copied',
      copyBtn: 'Copy',
      archivedToast: 'Archived',
      archivedWtAndBranchToast: 'Archived — worktree & branch removed',
      archivedWtToast: 'Archived — worktree removed',
      archivedPrunedToast: 'Archived — stale worktree pruned',
      archivedKeptDirtyToast: 'Archived — kept worktree (uncommitted changes)',
      archivedKeptUnmergedToast: 'Archived — kept worktree (unmerged commits)',
      archivedWtErrToast: (e) => `Archived — worktree kept (${e})`,
      archiveErrToast: 'Archive failed',
      toastCloseTip: 'Dismiss notification',
      toastExpandTip: 'Click to view full message',
      toastCollapseTip: 'Hide details',
      toastCopyBtn: 'Copy',
      toastCopiedBtn: 'Copied',
      cleanedWtAndBranchToast: 'Worktree & branch removed',
      cleanedWtToast: 'Worktree removed',
      cleanedPrunedToast: 'Stale worktree entry pruned',
      keptDirtyToast: 'Kept worktree: uncommitted changes present',
      keptUnmergedToast: 'Kept worktree: unmerged commits present',
      cleanupErrToast: 'Worktree cleanup failed',
      modalArchiveTitle: 'Archive thread',
      modalCleanTitle: 'Clean Git worktree',
      modalArchiveConfirm: 'Archive',
      modalArchiveForceConfirm: 'Force archive & delete',
      modalCleanConfirm: 'Clean worktree',
      modalCleanForceConfirm: 'Force remove',
      modalWorking: 'Working…',
      modalRemoveWtOpt: 'Also remove Git worktree & merged branch',
      modalDelBranchOpt: 'Also delete thread branch',
      modalForceWtOpt:
        'Force remove dirty/unmerged worktree (discards uncommitted changes & unmerged branch)',
      modalStatusClean: 'Clean & merged',
      modalStatusCherryPicked: 'Clean, cherry-picked',
      modalStatusMissing: 'Directory missing (will prune stale entry)',
      modalWarnDirtyUnmerged: (dirtyCount, aheadCount) => {
        const parts = [];
        if (dirtyCount > 0) {
          parts.push(`${dirtyCount} uncommitted change${dirtyCount === 1 ? '' : 's'}`);
        }
        if (aheadCount > 0) {
          parts.push(`${aheadCount} unmerged commit${aheadCount === 1 ? '' : 's'}`);
        }
        return `Detected ${parts.join(' and ')}. Safe cleanup preserves this worktree unless Force is checked.`;
      },
      emptyThreadsTitle: 'No active threads in this project',
      emptyThreadsBody:
        'Ask the Coordinator in the main chat to dispatch tasks in parallel, or click "+ New" above.',
      emptyArchived: 'No archived threads.',
      archivedFilterLabel: 'Filter archived threads',
      archivedFilterAll: 'All',
      archivedFilterPendingWt: 'Pending Worktree',
      archivedFilterAllTip: (n) => `Show all ${n} archived ${n === 1 ? 'thread' : 'threads'}`,
      archivedFilterPendingTip: (k) =>
        k > 0
          ? `Show ${k} archived ${k === 1 ? 'thread' : 'threads'} with leftover worktrees pending cleanup`
          : 'No archived threads with pending worktree cleanup',
      emptyArchivedPendingWt: 'No pending worktrees to clean up.',
      loadingArchived: 'Loading archived threads…',
      loadMoreArchived: (remaining, batch) =>
        `Load more archived (${batch} of ${remaining} remaining)`,
      loadMoreExternalCodex: (remaining, batch) =>
        `Load more sessions (${batch} of ${remaining} remaining)`,
      loadEarlierMessages: (remaining, batch) =>
        `Load earlier messages (${batch} of ${remaining} hidden)`,
      emptyWt: 'No isolated Git worktrees active.',
      fTitle: 'Thread title',
      fTitlePh: 'e.g., Fix OAuth token refresh race',
      fMode: 'Thread mode',
      fModeWorktree: 'Worktree',
      fModeReadOnly: 'Read-only',
      fModeReview: 'Code Review',
      fModeHintWorktree: (lbl) => `Creates an isolated Git worktree branch. Default model: ${lbl}`,
      fModeHintReadOnly: (lbl) => `Fast read-only check without Git worktree. Default model: ${lbl}`,
      fModeHintReview: (lbl) =>
        `Code review mode (createWorktree: false, threadType: "review"). Review default model: ${lbl}`,
      fModeHintNoGit: 'No Git repository detected — Worktree mode is unavailable.',
      fBranch: 'Git branch (optional)',
      fModel: 'Model',
      fTier: 'Effort',
      fWt: 'Create isolated Git worktree branch (uncheck for fast read-only checks)',
      fWtDisabled: 'Git worktree unavailable (no Git repository in this project)',
      fPrompt: 'Task instructions',
      fPromptPh: 'Describe the goal, bug, or check to run in the background…',
      fSubmit: 'Start thread',
      fCreating: 'Starting…',
      fCancel: 'Cancel',
      fErrReq: 'Title and instructions are required.',
      libMem: 'Shared Project Memory',
      libSave: 'Save & Broadcast',
      libSaving: 'Saving…',
      libReload: 'Reload',
      libSaved: 'Saved & broadcast to worktrees',
      libWt: 'Active Git Worktrees',
      wtClean: 'Clean',
      wtCherryPicked: 'Cherry-picked',
      backThreads: 'Threads',
      syncCoord: 'Sync',
      syncTip: 'Push conclusion to Coordinator',
      syncing: 'Syncing…',
      syncedOk: 'Synced ✓',
      syncNone: 'Up to date',
      syncErr: 'Sync failed',
      popoutTip: 'Open native conversation tab',
      sendTip: 'Send message (Enter)',
      runningStateTip: 'Thread is running — type a message to send follow-up',
      stopThreadTip: 'Stop running thread',
      stoppingThreadTip: 'Stopping thread…',
      stopThreadUnsupportedTip: 'Reload plugin or Antigravity window to enable stopping threads',
      stopThreadOk: 'Stop signal sent — thread stopped',
      stopThreadAlreadyIdleOk: 'Thread is already idle',
      stopThreadErr: 'Failed to stop thread',
      stopThreadUnsupportedErr:
        'Sidecar backend is outdated (missing thread cancel route). Toggle "APT" off and back on, or reload the Antigravity window.',
      briefTitle: 'Task Brief',
      briefExpand: 'Show all',
      briefCollapse: 'Show less',
      briefCtx: 'Inherited project memory & branch rules',
      userExpand: (n) => `Show all (${n} lines) ▾`,
      userCollapse: 'Show less ▴',
      pendingSend: 'Queued in background…',
      sending: 'Sending…',
      waking: 'Waking background thread…',
      thinkingOnly: 'Thinking',
      thinkingLive: 'Thinking…',
      taskResultFallbackTitle: 'Background task finished',
      traceSummary: (total, parts) =>
        `${total} step${total === 1 ? '' : 's'} (${parts.join(' / ')})`,
      traceCat: {
        read: 'read',
        search: 'search',
        edit: 'edit',
        cmd: 'cmd',
        mcp: 'mcp',
        tool: 'tool',
      },
      composerPh: 'Ask anything, / for skills & commands (Enter to send)…',
      slashBtnTip: 'Insert / for skills & commands',
      slashMenuLoading: 'Loading skills & commands…',
      slashMenuEmpty: 'No matching skills or commands',
      slashGroupSkills: 'Skills',
      slashGroupHost: 'Main Window Commands',
      slashHostBadge: 'Main Window',
      slashHostBadgeTip: 'Runs in the main Antigravity window',
      slashSkillChipLabel: 'Skill',
      slashSkillClearTip: 'Clear selected skill',
      slashHostPopoutToast: (cmd) =>
        `Copied ${cmd} — switched to main window, paste & send there`,
      slashHostCopiedToast: (cmd) => `Copied ${cmd} — paste & send in the main window`,
      slashHostBannerTitle: (cmd) => `${cmd} requires the main window`,
      slashHostBannerDesc:
        'Inline preview cannot trigger host client commands directly. Copy and switch to the main window to run it.',
      slashHostBannerSwitchBtn: 'Copy & Open Main Window',
      slashHostBannerSendPlainBtn: 'Send as Plain Text',
      slashHostBannerCancelBtn: 'Dismiss',
      slashSourceLabels: {
        workspace: 'Workspace',
        plugin: 'Plugin',
        global: 'Global',
        builtin: 'Built-in',
        host: 'Main Window',
      },
      slashSendInvalidActionErr:
        'Sidecar backend response missing send confirmation. Reload the plugin or window and retry.',
      modelSwitchTip: 'Switch model for next message',
      modelPendingTip: 'Pending — applies on next message',
      modelPendingPillTag: 'Next msg',
      modelPendingBannerFull: (live, next) => `Current ${live} -> Next msg uses ${next}`,
      modelPendingBannerCompact: (next) => `Next msg -> ${next}`,
      modelResetBtn: 'Revert',
      modelResetAria: (live) => (live ? `Revert to current model (${live})` : 'Revert to current model'),
      modelMenuTitle: 'Model',
      modelEffortTitle: 'Thinking Effort',
      modelBack: 'Back',
      modelRunningHint: 'Thread is running — new model applies on your next message',
      modelNextMsgHint: 'Applies on your next message',
      modelMenuCurrentBadge: 'Current',
      modelMenuNextBadge: 'Next',
      modelLoading: 'Loading models…',
      modelEmpty: 'Live model catalog unavailable',
      modelDefaultBadge: 'Default',
      modelGroupModels: 'Available Models',
      roleWorker: 'Worker',
      roleReadOnly: 'Read-only',
      roleReview: 'Code Review',
      readOnlyMode: 'Shared session',
      justNow: 'now',
      justNowAgo: 'just now',
      agoTime: (val, unit) => `${val}${unit} ago`,
      loadingChat: 'Loading conversation…',
      emptyChat: 'Waiting for first response…',
      threadLoadErrTitle: 'Failed to load conversation',
      threadLoadErrFallback: 'Could not load thread messages. Please try again.',
      threadLoadRetryBtn: 'Retry',
      settingsTip: 'Settings',
      settingsTitle: 'Settings',
      settingsTipWithUpdate: (ver) =>
        ver ? `Settings — Update available (v${ver})` : 'Settings — Update available',
      settingsTipReloadRequired: 'Settings — Reload plugin to apply updates',
      boardDriftPillLabel: 'Reload',
      boardDriftPillTip: 'Plugin updated on disk. Click to expand reload instructions.',
      boardDriftDetailsBtn: 'Details',
      boardDriftCollapseTip: 'Collapse to header badge',
      boardDriftBannerTitle: (mismatch, appliedVer) =>
        mismatch?.kind === 'stale_frontend'
          ? 'Webview outdated — reload required'
          : appliedVer
            ? `Updated to v${appliedVer} — reload required`
            : mismatch?.kind === 'stale_backend'
              ? 'Sidecar backend outdated — reload required'
              : mismatch?.reason === 'applied_update'
                ? 'Plugin update applied — reload required'
                : 'Plugin files updated — reload required',
      boardDriftBannerDesc: (mismatch) => {
        const parts = [];
        if (
          mismatch?.startedVersion &&
          mismatch?.diskVersion &&
          mismatch.startedVersion !== mismatch.diskVersion
        ) {
          parts.push(`v${mismatch.startedVersion} -> v${mismatch.diskVersion}`);
        }
        const sSha = String(mismatch?.startedGitSha || '').trim();
        const dSha = String(mismatch?.diskGitSha || '').trim();
        if (sSha && dSha) {
          const sa = sSha.toLowerCase();
          const sb = dSha.toLowerCase();
          if (!sa.startsWith(sb) && !sb.startsWith(sa)) {
            parts.push(`${sSha} -> ${dSha}`);
          }
        }
        if (mismatch?.appliedBranchTransition) {
          parts.push(`branch: ${mismatch.appliedBranchTransition}`);
        }
        const files = Array.isArray(mismatch?.changedFiles)
          ? mismatch.changedFiles.filter(Boolean)
          : [];
        if (files.length > 0) {
          const preview =
            files.slice(0, 2).join(', ') +
            (files.length > 2 ? ` (+${files.length - 2})` : '');
          parts.push(preview);
        }
        const guide =
          mismatch?.kind === 'stale_frontend'
            ? 'Panel UI lags behind the updated backend. Toggle "APT" off/on in Plugin Manager or reload the Antigravity window.'
            : 'Toggle "APT" off/on in Plugin Manager or reload the Antigravity window.';
        return parts.length > 0 ? `${parts.join('; ')} — ${guide}` : guide;
      },
      updateHdr: 'Version & Updates',
      updateInstallGit: 'Git Install',
      updateInstallRelease: 'Release Package',
      updateChannelLabel: 'Update Channel',
      updateChannelStable: 'Stable',
      updateChannelDev: 'Dev / Pre-release',
      updateChannelHintStable: 'Tracks origin/main and formal vX.Y.Z / stable releases.',
      updateChannelHintDev: 'Tracks origin/dev for early previews and latest improvements.',
      updateCurrentLabel: 'Current',
      updateTargetLabel: 'Target',
      updateBranchDetached: 'detached',
      updateBadgeChecking: 'Checking…',
      updateBadgeAvailable: 'Update available',
      updateBadgeSwitch: 'Switch channel',
      updateBadgeUpToDate: 'Up to date',
      updateBadgeDirty: 'Uncommitted edits',
      updateBadgeOffline: 'Offline',
      updateBadgeUnchecked: 'Not checked',
      updateBehindCommits: (n) => `${n} commit${n === 1 ? '' : 's'} behind`,
      updateAheadCommits: (n) => `${n} commit${n === 1 ? '' : 's'} ahead`,
      updateSwitchBranchHint: (cur, tgt) => `Switch ${cur || 'detached HEAD'} -> ${tgt}`,
      updateCheckedAgo: (ago) => `Last checked ${ago}`,
      updateNotCheckedYet: 'Click "Check for Updates" to query the latest version.',
      updateCheckBtn: 'Check for Updates',
      updateCheckingBtn: 'Checking…',
      updateApplyBtn: 'One-Click Update',
      updateSwitchApplyBtn: 'Switch & Update',
      updateApplyingBtn: 'Updating…',
      updateReleaseBtn: 'Open GitHub Releases ↗',
      updateReleaseNotesTitle: 'Release Notes',
      updateReleaseNotesLink: 'GitHub Release ↗',
      updateReleasePreBadge: 'Pre-release',
      updateDirtyWarn: (n) =>
        `Local plugin directory has ${n} uncommitted change${n === 1 ? '' : 's'}. One-click update is blocked to protect local edits (git reset --hard is never used).`,
      updateNonGitHint:
        'Non-Git installation detected. Local files will not be modified automatically; open GitHub Releases to download the latest version.',
      updateReloadBanner: (ver) =>
        `Updated to v${ver}. Toggle "APT" off and back on in the plugin manager, or reload the Antigravity window to take effect.`,
      updateModalTitle: 'Confirm Plugin Update',
      updateModalConfirm: 'Update Now',
      updateModalNote:
        'Runs a safe fast-forward Git update only when the working tree is clean. After updating, toggle APT or reload the Antigravity window to take effect.',
      updateToastUpToDate: 'Already up to date',
      updateToastReloadRequired: 'Plugin updated — reload plugin or window to apply',
      updateToastAvailable: (ver) => `Update available (v${ver})`,
      updateToastApplied: 'Updated — toggle plugin or reload window',
      updateToastCheckErr: 'Update check failed',
      updateToastApplyErr: 'Plugin update failed',
      apiTimeoutErr: (sec) => `Request timed out after ${sec}s. Please try again.`,
      apiHttpErr: (status) => `Sidecar request failed (HTTP ${status})`,
      apiInvalidJsonErr: 'Received an unexpected non-JSON response from the sidecar backend.',
      sidecarMismatchErr:
        'Sidecar backend process is outdated (missing new API routes). Toggle "APT" off and back on in the plugin manager, or reload the Antigravity window.',
      updateBadgeReloadRequired: 'Reload required',
      updateChannelMismatchHint:
        'Channel status is unavailable until the outdated sidecar backend process is reloaded.',
      updateBackendMismatchBanner: (startedVer, diskVer, detail = null) => {
        if (detail?.kind === 'stale_frontend') {
          const sSha = String(detail?.startedGitSha || '').trim();
          const dSha = String(detail?.diskGitSha || '').trim();
          const shaDiff =
            sSha &&
            dSha &&
            !sSha.toLowerCase().startsWith(dSha.toLowerCase()) &&
            !dSha.toLowerCase().startsWith(sSha.toLowerCase())
              ? `${sSha} -> ${dSha}`
              : '';
          if (startedVer && diskVer && startedVer !== diskVer) {
            const shaSuffix = shaDiff ? ` (${shaDiff})` : '';
            return `This panel UI (v${startedVer}) lags behind the restarted backend / disk version (v${diskVer})${shaSuffix}. Toggle "APT" off and back on in the plugin manager, or reload the Antigravity window.`;
          }
          if (shaDiff) {
            return `This panel UI (${sSha}) lags behind the updated backend / disk commit (${dSha}). Toggle "APT" off and back on in the plugin manager, or reload the Antigravity window.`;
          }
          if (detail?.reason === 'newer_backend_api') {
            return 'The sidecar backend has restarted on a newer API revision than this open panel UI. Toggle "APT" off and back on in the plugin manager, or reload the Antigravity window.';
          }
          return 'This panel UI is behind the restarted sidecar backend. Toggle "APT" off and back on in the plugin manager, or reload the Antigravity window.';
        }
        const files = Array.isArray(detail?.changedFiles)
          ? detail.changedFiles.filter(Boolean)
          : [];
        const filesPreview =
          files.length > 0
            ? ` (${files.slice(0, 2).join(', ')}${files.length > 2 ? ` +${files.length - 2}` : ''})`
            : '';
        if (startedVer && diskVer && startedVer !== diskVer) {
          return `Sidecar backend process (v${startedVer}) lags behind installed plugin files (v${diskVer})${filesPreview}. Toggle "APT" off and back on in the plugin manager, or reload the Antigravity window.`;
        }
        if (filesPreview) {
          return `Core plugin modules updated on disk${filesPreview} while the sidecar backend is still running cached startup code. Toggle "APT" off and back on in the plugin manager, or reload the Antigravity window.`;
        }
        return 'Sidecar backend process is behind the current UI version. Toggle "APT" off and back on in the plugin manager, or reload the Antigravity window.';
      },
      settingsBack: 'Back',
      settingsScopeGlobal: 'Global',
      settingsScopeProject: 'This Project',
      settingsScopeKickerGlobal: 'GLOBAL DEFAULTS',
      settingsScopeKickerProject: 'PROJECT OVERRIDE',
      settingsGlobalHint:
        'Applies to all projects unless overridden per project. Coordinator and "+ New" threads use these defaults when no model is explicitly specified.',
      settingsProjectHint: (proj) =>
        `Overrides global defaults for "${proj}" only. Choose "Follow Global Default" to inherit global settings.`,
      settingsModelsHdr: 'Default Worker Thread Models & Engines',
      settingsWorktreeLabel: 'Code-Editing / Worktree Threads',
      settingsWorktreeDesc: 'Used when creating isolated Git worktree branches (createWorktree: true).',
      settingsReadOnlyLabel: 'Read-Only / Investigation Threads',
      settingsReadOnlyDesc: 'Used for fast read-only checks or non-Git workspaces (createWorktree: false).',
      settingsReviewLabel: 'Code Review Threads',
      settingsReviewDesc:
        'Used for code review and cross-review threads (threadType: "review", createWorktree: false).',
      settingsFollowGlobal: (lbl) => `Follow Global Default (${lbl})`,
      settingsSave: 'Save',
      settingsSaving: 'Saving…',
      settingsSavedToast: 'Settings saved',
      settingsSaveErr: 'Failed to save settings',
      settingsResetGlobal: 'Reset to Defaults',
      settingsResetProject: 'Clear Project Override',
      settingsResetToast: 'Settings reset to defaults',
      settingsClearedProjectToast: 'Cleared project overrides',
      settingsEngineColLabel: 'Engine',
      settingsModelColLabel: 'Model',
      settingsTierColLabel: 'Effort',
      settingsTierDefault: 'Default',
      settingsTierStandard: 'Standard',
      settingsTierNone: '—',
      settingsInheritOption: 'Follow Coordinator (inherit)',
      settingsInheritDraftOption: 'Follow Coordinator (no turn yet)',
      settingsInheritWithModel: (lbl) => `Follow Coordinator (${lbl})`,
      settingsInheritShort: 'Follow Coordinator',
      settingsInheritActiveNote: (model) =>
        `Follow Coordinator tracks the model from the Coordinator's last executed turn (current: ${model}). After switching the model in the main composer, send one message for it to take effect.`,
      settingsInheritDraftNote:
        'Follow Coordinator tracks the model from the Coordinator\'s last executed turn. No executed turn has been recorded yet (draft state) — send a message in the Coordinator session to sync its model; until then, new threads fall back safely to Gemini Pro.',
      settingsRefreshModelsTip: 'Refresh live model catalog & Coordinator model',
      useSettingsDefault: (lbl) => `Use Settings Default (${lbl})`,
      usageTokensLabel: 'Tokens',
      usageCompactLine: 'Compact line',
      usageCompacts: (n) => `${n} ${n === 1 ? 'compact' : 'compacts'}`,
      usageDetailTip: (inp, out, cache) => `Input ${inp} | Output ${out} | Cache ${cache}`,
      usageDurationLabel: 'Runtime',
      usageDurationTip: ({ total, turn, turns, created }) =>
        `Total ${total} | Current turn ${turn} | ${turns} ${turns === 1 ? 'turn' : 'turns'}${created ? ` | Created ${created}` : ''}`,
      decisionsTitle: 'Pending Decisions',
      decisionBadge: 'Decision',
      decisionAutoTag: 'Auto hint',
      decisionToggleTip: 'Expand or collapse pending decisions',
      decisionDismissTip: 'Dismiss',
      decisionThreadTip: (tid) => `Locate thread ${tid}`,
      decisionWorking: 'Working…',
      decisionSentCoordToast: 'Decision sent to Coordinator',
      decisionDismissedToast: 'Decision dismissed',
      decisionActionErrToast: 'Decision action failed',
      decisionAutoMergeTitle: 'Worktree ready to merge',
      decisionAutoMergeSummary: (title, branch, commits) =>
        `${title}${branch ? ` (${branch}, +${commits} commit${commits === 1 ? '' : 's'})` : ` (+${commits} commit${commits === 1 ? '' : 's'})`}`,
      decisionAutoMergeBtn: 'Merge to target',
      decisionAutoArchiveTitle: (isCherry) =>
        isCherry ? 'Cherry-picked, ready to archive' : 'Merged, ready to archive',
      decisionAutoArchiveSummary: (title, branch) => `${title}${branch ? ` (${branch})` : ''}`,
      decisionAutoArchiveBtn: 'Accept & Archive',
      decisionDismissBtn: 'Dismiss',
      decisionCustomBtn: 'Other instruction',
      decisionCustomPlaceholder: 'Type custom instruction for Coordinator…',
      decisionCustomSendBtn: 'Send',
      decisionCustomEmptyToast: 'Please enter a custom instruction first',
      decisionCustomSentToast: 'Custom instruction sent to Coordinator',
      decisionCustomInputTip: 'Press Enter to send, Esc to collapse',
      decisionCustomUnsupportedErr: 'Custom instruction requires reloading the Sidecar service',
      decisionCustomTooLongToast: (max) => `Custom instruction cannot exceed ${max} characters`,
      decisionAlreadyResolvedToast: 'This decision has already been handled',
      memThinIndexTitle: 'Thin Index (Always Loaded)',
      memTopicsTitle: 'On-Demand Topic Knowledge',
      memNewTopicBtn: '+ New Topic',
      memBackIndexBtn: '← Thin Index',
      memDeleteTopicBtn: 'Delete',
      memEditTopicBtn: 'Edit',
      memTopicIdLabel: 'Topic ID (kebab-case)',
      memTopicTitleLabel: 'Topic title',
      memTopicKeywordsLabel: 'Trigger keywords / paths (comma-separated)',
      memTopicSummaryLabel: 'One-line summary',
      memTopicIdPh: 'e.g. ls-rpc, sidecar-ui',
      memTopicTitlePh: 'e.g. Sidecar UI Constraints',
      memTopicKeywordsPh: 'sidecars/threads/, app.js, DOM',
      memTopicSummaryPh: 'Short summary shown in the thin index table',
      memNewTopicBadge: 'New Topic',
      memEditingTopicBadge: (id) => `Topic: ${id}`,
      memDirtyTag: 'Unsaved',
      memSaveTopicBtn: 'Save Topic & Sync Index',
      memTopicSavedToast: (id) => `Saved topic ${id} & synced worktrees`,
      memTopicDeletedToast: (id) => `Deleted topic ${id} & updated index`,
      memTopicEmptyErr: 'Enter a valid lowercase kebab-case topic ID (e.g. "ls-rpc").',
      memTopicExistsErr: (id) => `Topic "${id}" already exists. Use a different ID or edit the existing topic.`,
      memSaveErrToast: 'Failed to save memory',
      memUnsupportedErr: 'Topic knowledge base requires reloading the Sidecar service.',
      memTopicsEmpty: 'No on-demand topic files yet. Split module-specific notes into topics to keep the thin index lean.',
      memSizeTag: (lines, bytes) => {
        const kb = bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`;
        return `${lines}L / ${kb}`;
      },
      memBudgetWarnText: (lines, maxLines, bytes, maxBytes) => {
        const limLines =
          Number.isFinite(Number(maxLines)) && Number(maxLines) > 0 ? Number(maxLines) : 60;
        const limBytes =
          Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : 4096;
        const limKbNum = limBytes / 1024;
        const limKb = Number.isInteger(limKbNum) ? `${limKbNum} KB` : `${limKbNum.toFixed(1)} KB`;
        const hasBytes =
          bytes !== undefined &&
          bytes !== null &&
          Number.isFinite(Number(bytes)) &&
          Number(bytes) >= 0;
        const sizePart = hasBytes ? ` / ${(Number(bytes) / 1024).toFixed(1)} KB` : '';
        return `Thin index is ${lines} lines${sizePart} (target <= ${limLines} lines and <= ${limKb}). Move domain details into topic files to keep worker prompts lean.`;
      },
      memMigrateTitle: 'Upgrade flat memory to two-tier knowledge',
      memMigrateDesc: (lines, legacyId) =>
        `project-memory.md has grown to ${lines} lines with no topic files yet. Let the Coordinator split it with AI, or create a zero-token local backup in "${legacyId}" and reset the thin index.`,
      memMigrateSplitBtn: 'Ask Coordinator to Split',
      memMigrateArchiveBtn: (legacyId) => `Local Backup to ${legacyId}`,
      memModalDelTitle: 'Delete knowledge topic',
      memModalDelWarn: (id) =>
        `Permanently remove .agents/memory/${id}.md, remove its row from the thin index table, and clean it from active worktrees.`,
      memModalDelConfirm: 'Delete topic',
      memModalArchiveTitle: 'Local backup to legacy topic & reset index',
      memModalArchiveWarn: (legacyId) =>
        `Local-only, zero-token backup: your full current project-memory.md will be saved intact to .agents/memory/${legacyId}.md (never overwrites existing topics) and project-memory.md will be reset to a blank thin index template. This action does NOT call AI to split modules. For AI-powered semantic splitting, choose "Ask Coordinator to Split" instead, or click "Split with AI" on the ${legacyId} topic card after archiving.`,
      memModalArchiveConfirm: 'Backup Locally & Reset',
      memModalSplitTitle: 'Ask Coordinator to split memory',
      memModalSplitWarn:
        'Sends a structured refactoring instruction to the active Project Coordinator to split project-memory.md into semantic topic files and tighten the thin index.',
      memModalSplitConfirm: 'Send to Coordinator',
      memLegacySplitBtn: 'Split with AI',
      memLegacySplitBtnTip: (id) =>
        `Send a structured instruction to the Coordinator to split ${id} into semantic topics and clean it up`,
      memModalLegacySplitTitle: 'Split legacy archive with AI',
      memModalLegacySplitWarn: (id) =>
        `Sends a structured instruction to the active Coordinator to read .agents/memory/${id}.md, decompose it into modular topic files, refine the thin index (<= 60 lines / ~4KB), verify zero omissions, and delete ${id}.md automatically.`,
      memModalLegacySplitConfirm: 'Send to Coordinator',
      memLegacySplitSentToast: (id) => `Sent AI split request for "${id}" to Coordinator`,
      memLegacySplitNeedCoordErr: 'Bind an active Coordinator conversation first before splitting with AI.',
      memLegacySplitUnsupportedErr: 'AI splitting for legacy topics requires reloading the Sidecar service.',
      memArchiveSuccessToast: (id) => `Backed up full memory locally to ${id} & reset thin index`,
      memSplitSentToast: 'Sent semantic split request to Coordinator',
      memMigrateErrToast: 'Memory upgrade failed',
      decisionAutoStallTitle: 'Thread appears stalled',
      decisionAutoStallSummary: (title, dur) => `${title} (stalled ~${dur})`,
      decisionAutoStallInspectBtn: 'Ask Coordinator to Inspect',
      decisionAutoStallSnoozeBtn: 'Snooze',
      wdPatrolBtn: 'Patrol',
      wdPatrolStalledBtn: (n) => `Stalled ${n}`,
      wdPatrolOffBtn: 'Watchdog off',
      wdPatrolBusy: 'Patrolling…',
      wdPatrolClockAgo: (clock, ago) => `${clock} (${ago})`,
      wdPatrolTip: (enabled, lastPatrol, thrMin, intervalSec = 30) => {
        const sec = Math.max(1, Math.round(Number(intervalSec) || 30));
        return enabled
          ? `Watchdog active (every ${sec}s, threshold ${thrMin}m, last patrol: ${lastPatrol}) - click to patrol now`
          : `Watchdog disabled (last patrol: ${lastPatrol}) - click to run a one-time patrol`;
      },
      wdPatrolOkToast: (checked, stalled) =>
        stalled > 0
          ? `Patrol finished: ${stalled} stalled (${checked} checked)`
          : `Patrol finished: ${checked} active ${checked === 1 ? 'thread' : 'threads'} healthy`,
      wdPatrolSkippedToast: 'No active threads to patrol',
      wdPatrolErrToast: 'Watchdog patrol failed',
      wdStalledBadge: 'Possibly stalled',
      wdSnoozedBadge: 'Snoozed',
      wdStallDetail: (dur, deferred) =>
        deferred
          ? `No progress for ~${dur} (Coordinator busy, alert queued)`
          : `No progress for ~${dur}`,
      wdSnoozeDetail: (rem) => `Watchdog snoozed (${rem} remaining)`,
      wdWakeBtn: 'Inspect Now',
      wdWakingBtn: 'Checking…',
      wdSnoozeBtn: (min) => `Snooze ${min}m`,
      wdUnsnoozeBtn: 'Resume',
      wdWakeSentToast: 'Stall alert sent to Coordinator',
      wdWakeDeferredToast: 'Coordinator is busy; alert queued until idle',
      wdWakeHealthyToast: 'Thread looks healthy (not stalled)',
      wdSnoozedToast: (min) => `Watchdog snoozed for ${min}m`,
      wdUnsnoozedToast: 'Watchdog monitoring resumed',
      wdSnoozeErrToast: 'Failed to update snooze state',
      wdUnsupportedErr: 'Watchdog patrol requires reloading the Sidecar service',
      wdHdr: 'Background Watchdog Patrol',
      wdBadgeOn: 'Active',
      wdBadgeOff: 'Disabled',
      wdBadgeReload: 'Reload required',
      wdEnabledLabel: 'Automatic Stall Detection',
      wdEnabledFollow: (onOff) => `Follow Global (${onOff})`,
      wdEnabledOn: 'Enabled',
      wdEnabledOff: 'Disabled',
      wdDescGlobal:
        'Runs per-project in the Sidecar background process with zero LLM token burn. Defers alerts while Coordinator is running.',
      wdDescProject: (proj) =>
        `Overrides Watchdog patrol for "${proj}" only. Leave numeric fields blank to inherit global values.`,
      wdIntervalLabel: 'Patrol interval (sec)',
      wdStallLabel: 'Stall threshold (min)',
      wdBgTaskLabel: 'Bg task threshold (min)',
      wdMismatchLabel: 'Mismatch grace (min)',
      wdCooldownLabel: 'Alert cooldown (min)',
      wdEscalatedLabel: 'Escalated cooldown (min)',
      wdSaveBtn: 'Save Watchdog',
      wdSavingBtn: 'Saving…',
      wdResetGlobalBtn: 'Reset Watchdog',
      wdResetProjectBtn: 'Clear Project Override',
      wdPatrolNowBtn: 'Patrol Now',
      wdSavedToast: 'Watchdog settings saved',
      wdResetToast: 'Watchdog settings reset to defaults',
      wdClearedProjToast: 'Cleared project watchdog override',
      wdSaveErr: 'Failed to save watchdog settings',
      wdMetaParts: (source, lastPatrol, stalledCount, intervalSec = 30) => {
        const sec = Math.max(1, Math.round(Number(intervalSec) || 30));
        const items = [
          { kind: 'source', text: String(source || '') },
          { kind: 'interval', text: `Every ${sec}s` },
          { kind: 'patrol', text: `Last patrol: ${lastPatrol}` },
        ];
        if (stalledCount > 0) items.push({ kind: 'stalled', text: `Stalled: ${stalledCount}` });
        return items.filter((item) => item.text);
      },
      wdMetaLine: (source, lastPatrol, stalledCount, intervalSec = 30) => {
        const sec = Math.max(1, Math.round(Number(intervalSec) || 30));
        return `${source}, Every ${sec}s, Last patrol: ${lastPatrol}${stalledCount > 0 ? `, Stalled: ${stalledCount}` : ''}`;
      },
      wdSourceProject: 'Project override',
      wdSourceGlobal: 'Global defaults',
      wdNeverPatrolled: 'not yet patrolled',
      batchArchiveBtnCount: (k) => `Archive Ready (${k})`,
      batchArchiveBtnEmpty: 'Archive Ready',
      batchArchiveReadyTip: (k, ids) =>
        `Ask Coordinator to batch archive ${k} clean, merged Worktree${k === 1 ? '' : 's'}${ids ? ` (${ids})` : ''}`,
      batchArchiveEmptyTip: 'No clean, merged Worktrees ready to archive',
      batchArchiveNoCoordTip: 'Bind a Project Coordinator first to batch archive worktrees',
      batchArchiveUnsupportedTip: 'Reload plugin or Antigravity window to enable batch archiving',
      batchArchiveUnsupportedErr:
        'Sidecar backend is outdated (missing batch worktree archive route). Toggle "APT" off and back on, or reload the Antigravity window.',
      batchArchiveModalTitle: 'Batch Archive Ready Worktrees',
      batchArchiveModalHeadline: (k) =>
        `Detected ${k} clean, merged Worktree${k === 1 ? '' : 's'} ready for Coordinator to archive:`,
      batchArchiveModalSafePill: 'Clean & merged only',
      batchArchiveModalNotice:
        'Safety guarantee: Worktrees that are running, have uncommitted changes, or have unmerged commits will NOT be touched. The backend re-verifies clean & merged status before instructing Coordinator to archive each Worktree and delete its branch.',
      batchArchiveModalConfirm: (k) => `Archive via Coordinator (${k})`,
      batchArchiveModalWorking: 'Notifying Coordinator…',
      batchArchiveSentToast: (k) =>
        `Notified Coordinator to archive ${k} ready Worktree${k === 1 ? '' : 's'}`,
      batchArchiveErrToast: 'Failed to request batch worktree archive',
      fEngineLabel: 'Execution engine',
      fEngineAgy: 'Antigravity',
      fEngineCodex: 'Codex CLI',
      codexBadgeLabel: 'Codex',
      codexRoleLabel: 'Codex CLI',
      codexHdr: 'Codex CLI Execution Engine',
      codexBadgeReady: 'Ready',
      codexBadgeUnauth: 'Login needed',
      codexBadgeMissing: 'Not installed',
      codexBadgeReload: 'Reload required',
      codexCliLabel: 'CLI',
      codexAuthLabel: 'Auth',
      codexBinMissing: 'Codex CLI not detected',
      codexAuthOk: (mode) => (mode ? `Authenticated (${mode})` : 'Authenticated'),
      codexAuthMissing: 'Not logged in — run `codex login` in your terminal',
      codexPathLabel: 'Binary path override (optional)',
      codexPathPh: 'Auto-detect codex / PATH / npm shim',
      codexPathDesc:
        'Leave empty to auto-detect configured path, PATH, npm global shim, or desktop bundle; no shell execution is ever used.',
      codexDefaultEnginesLabel: 'Default Execution Engine per Mode',
      codexEngWorktree: 'Worktree',
      codexEngReadOnly: 'Read-only',
      codexEngReview: 'Review',
      codexEngFollowGlobal: (eng) => `Follow Global (${eng})`,
      codexConfigTomlLabel: 'Follow Codex config.toml',
      codexDefaultModelAuto: (lbl) => (lbl ? `Follow Codex config (${lbl})` : 'Follow Codex config.toml'),
      codexEffortFollowConfig: 'Auto (model default)',
      codexCatalogSrcCache: 'models_cache.json',
      codexCatalogSrcBundled: 'CLI built-in catalog',
      codexCatalogSrcConfig: 'config.toml',
      codexModeRowDesc: (effLbl, srcLabel) =>
        `Codex CLI (${effLbl})${srcLabel ? ` | Offline catalog: ${srcLabel}` : ''}`,
      codexSandboxGrp: 'Worktree Sandbox Policy',
      codexSandboxFollow: (sb) => `Follow Global (${sb})`,
      codexSandboxWorkspace: 'workspace-write',
      codexSandboxDanger: 'danger-full-access',
      codexSandboxDesc:
        'Worktree threads default to workspace-write (never). Read-only and Code Review Codex threads always remain fixed read-only.',
      codexSaveBtn: 'Save Codex Settings',
      codexSavingBtn: 'Saving…',
      codexResetGlobalBtn: 'Reset',
      codexResetProjectBtn: 'Clear Project Override',
      codexInstallBtn: 'One-Click Install',
      codexCopyLoginBtn: 'Copy `codex login`',
      codexCopiedCmdToast: 'Command copied to clipboard',
      codexSettingsBtn: 'Codex Settings',
      codexDrawerMissingWarn:
        'Codex CLI was not found on this host. Click One-Click Install or configure a path in Settings.',
      codexDrawerUnauthWarn:
        'Codex CLI is installed, but not logged in. Run `codex login` in your terminal before running tasks.',
      codexUnsupportedHint:
        'The running Sidecar backend predates Codex CLI support. Reload the window to enable Codex execution.',
      codexSavedToast: 'Codex settings saved',
      codexResetToast: 'Codex settings reset to defaults',
      codexClearedProjToast: 'Cleared project Codex overrides',
      codexSaveErr: 'Failed to save Codex settings',
      codexDangerModalTitle: 'Enable Full Host Access (danger-full-access)?',
      codexDangerModalWarn:
        'Warning: danger-full-access removes Codex workspace sandbox isolation and allows unrestricted filesystem and command execution on your machine. Use workspace-write unless a task explicitly needs host-wide access.',
      codexDangerModalConfirm: 'Enable danger-full-access',
      codexInstallModalTitle: 'Install Codex CLI (@openai/codex)',
      codexInstallModalInfo: (cmd) =>
        `Runs fixed safe command without shell interpolation: ${cmd}`,
      codexInstallModalConfirm: 'Install Now',
      codexInstallWorking: 'Installing…',
      codexInstallSuccessToast: 'Codex CLI installed successfully',
      codexInstallNeedsLoginToast: 'Codex CLI installed; run `codex login` in terminal to sign in',
      codexInstallStalePathWarn: (p) =>
        `Codex CLI was installed on PATH, but custom path "${p}" is missing; clear Binary path override in Settings.`,
      codexInstallNoNpmErr:
        'npm was not found on this host. Install Node.js (nodejs.org) first, then run npm install -g @openai/codex.',
      codexInstallInvalidActionErr:
        'Installation aborted: backend did not confirm action="codex_install".',
      codexCopyBtn: 'Copy command',
      codexCopyDoneBtn: 'Copied',
      codexRunningPlaceholder:
        'Current Codex turn is running. Stop it or wait for completion before sending a follow-up…',
      codexRunningFollowUpWarn:
        'Current Codex turn is running. Stop it or wait for completion before sending a follow-up.',
      codexSendWorktreeRemovedErr:
        'Isolated worktree was removed; direct writes to the main repository are blocked. Create a new Worktree thread instead.',
      stError: 'Failed',
      errBadgeLabel: 'Exited abnormally',
      subErrorDefault: 'Codex process exited abnormally (open preview for details)',
      traceExitCode: (code) => `exit ${code}`,
      traceMoreFiles: (n) => `+${n} more`,
      traceDiffLabel: 'Diff',
      codexResumeBtn: 'Copy resume',
      codexResumeBtnTip: (sid) =>
        sid
          ? `Copy: codex resume ${sid}`
          : 'No Codex session ID recorded yet (retry to start session)',
      codexResumeCopiedToast: 'Copied `codex resume` command',
      codexResumeMissingToast: 'No Codex session ID recorded yet',
      codexSandboxTitle: (mode) => `Codex sandbox policy: ${mode}`,
      slashCodexEmptyHint:
        'No Codex-compatible workspace skills matched (host IDE commands hidden).',
      extCodexSecTitle: 'External Native Codex Sessions',
      extCodexReadOnlyBadge: 'Read-only',
      extCodexExternalBadge: 'External Codex',
      extCodexOriginRepo: 'Main Repo',
      extCodexOriginWorktree: 'Worktree',
      extCodexPreviewBtn: 'Preview',
      extCodexRefreshBtn: 'Refresh',
      extCodexRefreshTip: 'Scan external ~/.codex/sessions for this project',
      extCodexToggleTip: 'Expand or collapse external native Codex sessions',
      extCodexLoading: 'Scanning external Codex sessions…',
      extCodexEmpty: 'No external native Codex sessions found for this project.',
      extCodexLoadErr: 'Failed to scan external Codex sessions',
      extCodexRetryBtn: 'Retry',
      extCodexMetaReadOnlyNotice:
        'Read-only preview of an external native Codex CLI session (no execution or edits)',
      extCodexFooterNotice:
        'Read-only mode — copy the codex resume command above to continue in terminal.',
      extCodexTruncatedHint: (shownMb, totalMb) =>
        `Head + latest ~${shownMb}MB of ${totalMb}MB log`,
      extCodexRefreshDetailTip: 'Reload external session timeline',
      extCodexCopyPathBtn: 'Path',
      extCodexLocalArchiveBadge: 'Local archive',
      extCodexLocalArchiveBadgeTip:
        'Read-only conversation preview; archiving is soft-stored locally in APT and never modifies or deletes files under ~/.codex/.',
      extCodexViewActive: 'Active',
      extCodexViewArchived: 'Archived',
      extCodexArchivedBadge: 'Archived',
      extCodexArchivedLoading: 'Loading archived external Codex sessions…',
      extCodexArchivedEmpty: 'No archived external Codex sessions for this project.',
      extCodexMissingOnDiskBadge: 'Log missing',
      extCodexMissingOnDiskTip:
        'Original rollout JSONL file was deleted or moved on disk; only the local APT archive record remains.',
      extCodexArchiveBtn: 'Archive',
      extCodexArchiveBtnTip: 'Soft-archive locally in APT (never modifies ~/.codex/ files)',
      extCodexBatchArchiveBtn: (n) => `Archive All (${n})`,
      extCodexBatchArchiveTip:
        'Soft-archive all active external Codex sessions for this project locally in APT',
      extCodexUnarchiveBtn: 'Restore',
      extCodexUnarchiveBtnTip: 'Restore this session back to the active external Codex list',
      extCodexBatchUnarchiveBtn: (n) => `Restore All (${n})`,
      extCodexBatchUnarchiveTip:
        'Restore all archived external Codex sessions for this project back to active',
      extCodexArchiveModalTitleSingle: 'Archive External Codex Session',
      extCodexArchiveModalTitleBatch: 'Batch Archive External Codex Sessions',
      extCodexArchiveModalHeadlineBatch: (n) =>
        `Soft-archive ${n} active external Codex sessions for this project?`,
      extCodexLocalArchivePill: 'APT local soft-archive only',
      extCodexArchiveModalNotice:
        'This only records a reversible archive marker inside APT local state and never modifies, moves, or deletes any native files or databases under ~/.codex/.',
      extCodexArchiveModalConfirmSingle: 'Archive Locally',
      extCodexArchiveModalConfirmBatch: (n) => `Archive All (${n})`,
      extCodexArchiveModalOverflow: (n) => `And ${n} more external Codex sessions`,
      extCodexArchiveSuccessSingleToast: 'Archived locally in APT (~/.codex/ unchanged)',
      extCodexArchiveSuccessBatchToast: (n) =>
        `Archived ${n} external Codex session(s) locally in APT`,
      extCodexUnarchiveSuccessSingleToast: 'Restored to active external Codex sessions',
      extCodexUnarchiveSuccessBatchToast: (n) =>
        `Restored ${n} external Codex session(s) to active`,
      extCodexArchiveErrToast: 'Failed to archive external Codex session(s)',
      extCodexUnarchiveErrToast: 'Failed to restore external Codex session(s)',
      extCodexArchiveUnsupportedErr:
        'External Codex archive requires reloading the sidecar backend (API rev 19).',
      extCodexMetaLocalArchiveNotice:
        'Read-only preview of an external native Codex CLI session (local archive never modifies ~/.codex/)',
      boardConflictPillLabel: 'Conflict',
      boardConflictPillTip: 'Duplicate APT / project-threads plugin install detected. Click for details.',
      boardConflictInspectBtn: 'Inspect',
      boardConflictCollapseTip: 'Collapse to header badge',
      boardConflictBannerTitle: (guard) =>
        guard?.severity === 'warning'
          ? 'Duplicate plugin directory detected in ~/.gemini/config/plugins'
          : 'Dual plugin install conflict detected (apt & project-threads)',
      boardConflictBannerDesc: (guard) => {
        const count = Array.isArray(guard?.conflicts) ? guard.conflicts.length : 0;
        const firstPath = guard?.conflicts?.[0]?.dirPath || '';
        return firstPath
          ? `Found ${count} extra copy at ${firstPath}. Open Settings to inspect paths and copy a manual removal command.`
          : 'Multiple APT / project-threads plugin directories are installed. Open Settings to clean up duplicate copies manually.';
      },
      installGuardCardTitle: (guard) =>
        guard?.status === 'legacy_dir_inplace'
          ? 'In-Place Upgrade Notice (plugins/project-threads)'
          : 'Plugin Installation Guard',
      installGuardBadgeCritical: 'Active Conflict',
      installGuardBadgeWarning: 'Duplicate Folder',
      installGuardBadgeInfo: 'Directory Notice',
      installGuardDualDesc:
        'Multiple copies of APT / project-threads exist under config/plugins. To avoid duplicate hooks or MCP servers, back up if needed and manually remove any unwanted copy, then reload Antigravity.',
      installGuardInplaceDesc:
        'APT v2.0 is running cleanly via an in-place upgrade inside config/plugins/project-threads. Everything works as expected; when convenient you may move or reinstall under config/plugins/apt.',
      installGuardTagCurrent: 'Running',
      installGuardTagEnabled: 'Enabled',
      installGuardTagDisabled: 'Disabled',
      installGuardTagUnknown: 'Enabled (Default)',
      installGuardCopyCmdBtn: 'Copy command',
      installGuardCopiedToast: 'Removal command copied — run it manually in terminal and reload Antigravity',
      migrationNoticeTitle: 'Migrated from Project Threads v1.x to APT v2.0',
      migrationNoticeDesc:
        'State was migrated cleanly to APT. This Coordinator session still uses the legacy project-threads_coordinator server name — switch to a fresh Coordinator or dismiss this notice.',
      migrationSwitchBtn: 'Switch Coordinator',
      migrationDismissBtn: 'Dismiss',
      migrationDismissErr: 'Failed to dismiss migration notice',
      migrationDismissUnsupportedErr:
        'Sidecar backend is outdated (missing migration dismiss route). Toggle "APT" off and back on, or reload the Antigravity window.',
      boardInitErrTitle: 'Unable to load project board',
      boardInitErrDesc: 'Sidecar state sync timed out or is temporarily unavailable.',
      boardInitErrReasonLabel: (msg) => `Reason: ${msg}`,
      boardInitErrFallback: 'Connection timed out or returned an error',
      boardInitRetryBtn: 'Retry Now',
      boardInitRetryingBtn: 'Retrying…',
    },

    'zh-CN': {
      panelTitle: 'APT',
      liveOk: '实时',
      liveStale: '重连中',
      liveTipOk: '自动实时同步',
      liveTipStale: '正在重新连接侧边栏服务…',
      tabThreads: '线程',
      tabLibrary: '知识库',
      tabArchived: '已归档',
      newBtn: '新建',
      drawerTitle: '新建后台工作线程',
      closeTip: '关闭',
      bindBtn: '绑定总控',
      boundToast: '已绑定总控会话',
      coordCalmBtn: '总控会话',
      coordJumpBtn: '← 回到总控',
      coordJumpTip: '将左侧主窗口切回总控会话',
      coordCardOpen: '打开总控 ↗',
      coordCardBack: '← 切回总控',
      coordSwitchBtn: '切换总控',
      coordSwitchThisBtn: '换绑当前',
      coordSwitchTip: '切换或换绑当前项目的总控会话',
      coordSwitchThisTip: '将当前主窗口会话设为新总控（自动迁移活跃线程）',
      rebindModalTitle: '切换项目总控会话',
      rebindModalOldLabel: '原总控会话',
      rebindModalNewLabel: '新总控会话',
      rebindModalUnselected: '请选择或输入会话 ID',
      rebindModalSelectLabel: '选择本项目会话',
      rebindModalSelectPlaceholder: '请选择本项目已有会话…',
      rebindModalSelectManual: '手动输入目标会话 ID…',
      rebindModalInputLabel: '目标会话 ID',
      rebindModalInputPh: '输入或粘贴新总控会话 UUID…',
      rebindModalCurrentTag: '当前主窗口',
      rebindModalRetiredTag: '已退场',
      rebindModalHostHint: '已自动预填当前主窗口会话，确认即可一键换绑。',
      rebindModalOnOldCoordHint:
        '当前主窗口仍停留在原总控会话。如需新建干净总控，请直接点击下方「一键新建总控会话并切换」；或先在左侧新建/打开另一个对话后再点「换绑当前」。',
      rebindModalOnWorkerHint:
        '当前主窗口正在查看工作线程，工作线程不能绑定为总控。可直接点击下方「一键新建总控会话并切换」，或从列表选择其他项目会话。',
      rebindModalNoHostHint:
        '可点击下方「一键新建总控会话并切换」创建新总控，或从本项目已有会话中选择 / 粘贴目标会话 UUID。',
      rebindCreateBoxTitle: '快捷操作：新建干净总控会话',
      rebindCreateBoxDesc:
        '将在当前项目自动创建空白新会话，迁移所有活跃工作线程，并自动将左侧主窗口切换过去。',
      rebindCreateBtn: '+ 一键新建总控会话并切换',
      rebindCreateWorking: '正在新建并切换…',
      rebindCreateSuccessToast: (n) =>
        n > 0 ? `已新建总控会话并切换（迁移 ${n} 个活跃线程）` : '已新建总控会话并切换',
      rebindCreateErrToast: '新建并切换总控失败',
      rebindCreateUnsupportedErr: '后台服务版本较旧，请重载插件面板后再试。',
      rebindCandidatesLoading: '正在检索本项目可用会话…',
      rebindCandidatesEmptyWithCreate:
        '当前项目下暂无其他非工作线程会话。建议直接点击上方「一键新建总控会话并切换」，或先新建对话后再点「换绑当前」。',
      rebindCandidatesEmptyLegacy:
        '当前项目下暂无其他非工作线程会话。请先在左侧主窗口新建一个对话再点「换绑当前」，或在下方粘贴目标会话 UUID。',
      rebindModalMigratePill: (n) =>
        n > 0 ? `将同步迁移 ${n} 个活跃线程` : '当前无待迁移活跃线程',
      rebindModalNotice:
        '本项目下未归档的活跃线程回调将自动改绑至新总控，原总控将标记退场保护；已归档线程与其他项目不受影响。',
      rebindModalConfirm: '确认切换',
      rebindModalSwitching: '切换中…',
      rebindErrEmpty: '请输入或选择目标会话 ID。',
      rebindErrInvalidFormat:
        '会话 ID 格式无效：不能包含空格或换行，且长度不超过 200。请勿填写会话标题，可点击上方一键新建总控、从列表选择或粘贴纯 UUID。',
      rebindErrSame: '目标会话已是当前活跃总控。',
      rebindErrWorker: '不能将工作线程（Worker Thread）绑定为项目总控。',
      rebindErrToast: '切换总控失败',
      rebindSuccessToast: (n) =>
        n > 0 ? `已切换总控（迁移 ${n} 个活跃线程）` : '已切换项目总控',
      switchedCoordToast: '已切回总控会话',
      kickerCoord: '总控会话',
      kickerProject: '当前项目',
      defaultProjTitle: '当前项目',
      triageStats: {
        waiting: '个待你确认',
        working: '个执行中',
        idle: '个已就绪',
        empty: '当前暂无活跃线程',
        joinSep: '，',
      },
      triageSummary: (w, r, i) => {
        const parts = [];
        if (w > 0) parts.push(`${w} 个待你确认`);
        if (r > 0) parts.push(`${r} 个执行中`);
        if (i > 0) parts.push(`${i} 个已就绪`);
        return parts.length ? parts.join('，') : '当前暂无活跃线程';
      },
      sortPriority: '按状态',
      sortRecent: '按最新',
      cardRunning: '执行中',
      secThreads: '工作线程',
      threadsToggleTip: '展开或收起工作线程',
      threadsToggleAria: (n) => `工作线程 (${n})，展开或收起`,
      stRunning: '执行中',
      stConfirm: '待确认',
      stReview: '待审阅',
      stReady: '已就绪',
      nowLabel: '当前',
      waitLabel: '待办',
      statusLabel: '状态',
      foldTip: '展开或收起步骤详情',
      tasksHdrHtml: (done, total) => `<b>${done} / ${total}</b> 个线程已就绪`,
      waitingChip: (n) => `${n} 待确认`,
      subheadWaiting: (n) => `待你确认 ${n}`,
      subheadCompleted: (n) => `已完成 / 空闲 ${n}`,
      subheadRecent: (n) => `最近活跃 ${n}`,
      subheadArchived: (n) => `已归档 ${n}`,
      subWaitingConfirm: '等待你确认方案或结果',
      subWaitingReview: '已完成，待你审阅',
      subWaitingReviewPrimary: '已完成',
      subWaitingReviewAction: '待你审阅',
      inlineMetaJoinSep: '，',
      subWorkingDefault: '正在分析与处理…',
      subSyncedCoord: '已同步至总控',
      subIdleReady: '已就绪',
      subCommits: (n) => `+${n} 次提交`,
      subDirty: (n) => `${n} 处修改`,
      toolVerb: {
        read: '读取',
        edit: '修改',
        cmd: '执行',
        search: '搜索',
        mcp: '调用',
        focus: '',
        other: '运行',
      },
      traceVerb: {
        analyzing: '正在分析',
        analyzed: '已分析',
        editing: '正在修改',
        edited: '已修改',
        runningCmd: '正在执行',
        ranCmd: '已执行',
        searching: '正在搜索',
        searched: '已搜索',
        calling: '正在调用',
        called: '已调用',
        using: '正在使用',
        used: '已使用',
      },
      fmtDuration: (m, s) => (m > 0 ? (s > 0 ? `${m}分${s}秒` : `${m}分`) : `${s}秒`),
      workedFor: (dur) => `已执行 ${dur}`,
      thoughtFor: (dur) => `已思考 ${dur}`,
      stepsUnit: (n) => `${n} 步`,
      actMarkReadTip: '标记为已审阅',
      markedReadToast: '已标记为已阅',
      actOpenNative: '打开会话',
      actPopoutMain: '主窗打开 ↗',
      actPreview: '内联预览',
      actFolder: '目录',
      actCopyPath: '复制路径',
      actOpenThread: '打开会话',
      actArchive: '归档',
      actCleanWt: '清理 Worktree',
      actCleanWtTip: '移除残留的 Git Worktree 目录与已合并分支',
      copiedPath: '已复制路径',
      copiedCode: '已复制',
      copyBtn: '复制',
      archivedToast: '已归档',
      archivedWtAndBranchToast: '已归档，已清理 Worktree 及分支',
      archivedWtToast: '已归档，已清理 Worktree',
      archivedPrunedToast: '已归档，已清理失效 Worktree 记录',
      archivedKeptDirtyToast: '已归档，保留 Worktree（存在未提交修改）',
      archivedKeptUnmergedToast: '已归档，保留 Worktree（存在未合并提交）',
      archivedWtErrToast: (e) => `已归档，Worktree 未移除（${e}）`,
      archiveErrToast: '归档失败',
      toastCloseTip: '关闭提示',
      toastExpandTip: '点击查看完整信息',
      toastCollapseTip: '收起详情',
      toastCopyBtn: '复制',
      toastCopiedBtn: '已复制',
      cleanedWtAndBranchToast: '已清理 Worktree 及分支',
      cleanedWtToast: '已清理 Worktree',
      cleanedPrunedToast: '已清理失效 Worktree 记录',
      keptDirtyToast: '未移除：Worktree 存在未提交修改',
      keptUnmergedToast: '未移除：分支存在未合并提交',
      cleanupErrToast: '清理 Worktree 失败',
      modalArchiveTitle: '归档工作线程',
      modalCleanTitle: '清理 Git Worktree',
      modalArchiveConfirm: '确认归档',
      modalArchiveForceConfirm: '强制归档并删除',
      modalCleanConfirm: '清理 Worktree',
      modalCleanForceConfirm: '强制移除',
      modalWorking: '处理中…',
      modalRemoveWtOpt: '同时移除 Git Worktree 目录并清理已合并分支',
      modalDelBranchOpt: '同时删除关联的线程 Git 分支',
      modalForceWtOpt: '强制删除未提交或未合并的 Worktree（将丢弃未提交改动与未合并分支）',
      modalStatusClean: '干净且已合并',
      modalStatusCherryPicked: '干净且已 cherry-pick 合入',
      modalStatusMissing: '目录已不存在（将自动清理残留记录）',
      modalWarnDirtyUnmerged: (dirtyCount, aheadCount) => {
        const parts = [];
        if (dirtyCount > 0) parts.push(`${dirtyCount} 处未提交修改`);
        if (aheadCount > 0) parts.push(`${aheadCount} 个未合并提交`);
        return `检测到 ${parts.join('和')}。默认会保留该 Worktree 目录以防丢失改动；如需强制删除请勾选下方选项。`;
      },
      emptyThreadsTitle: '当前项目暂无活跃线程',
      emptyThreadsBody:
        '在中央总控会话直接派发并行任务，或点击右上角「+ 新建」手动创建。',
      emptyArchived: '暂无已归档线程。',
      archivedFilterLabel: '筛选已归档线程',
      archivedFilterAll: '全部',
      archivedFilterPendingWt: '待清理 Worktree',
      archivedFilterAllTip: (n) => `显示全部 ${n} 条已归档线程`,
      archivedFilterPendingTip: (k) =>
        k > 0
          ? `仅显示仍挂有待清理 Worktree 的 ${k} 条已归档线程`
          : '当前没有仍挂有待清理 Worktree 的已归档线程',
      emptyArchivedPendingWt: '当前暂无待清理的 Worktree。',
      loadingArchived: '正在加载已归档线程…',
      loadMoreArchived: (remaining, batch) =>
        `加载更多已归档（再加载 ${batch} 条，剩余 ${remaining} 条）`,
      loadMoreExternalCodex: (remaining, batch) =>
        `加载更多会话（再加载 ${batch} 条，剩余 ${remaining} 条）`,
      loadEarlierMessages: (remaining, batch) =>
        `加载更早记录（再加载 ${batch} 条，剩余 ${remaining} 条）`,
      emptyWt: '当前暂无独立 Git Worktree 目录。',
      fTitle: '线程标题',
      fTitlePh: '例如：排查提前建单未触发自动清关的前置条件',
      fMode: '线程模式',
      fModeWorktree: '代码编辑',
      fModeReadOnly: '只读排查',
      fModeReview: '代码审查',
      fModeHintWorktree: (lbl) => `创建独立 Git Worktree 隔离分支。当前默认模型：${lbl}`,
      fModeHintReadOnly: (lbl) => `快速只读排查（无 Git Worktree 开销）。当前默认模型：${lbl}`,
      fModeHintReview: (lbl) =>
        `代码审查模式（无 Worktree，threadType: "review"）。当前 Review 默认模型：${lbl}`,
      fModeHintNoGit: '当前项目未关联 Git 仓库，代码编辑（Worktree）模式不可用。',
      fBranch: 'Git 分支名（可选）',
      fModel: '模型',
      fTier: '档位',
      fWt: '创建独立 Git Worktree 隔离副本（纯只读代码排查可取消勾选）',
      fWtDisabled: '当前项目未关联 Git 仓库（仅支持无 Worktree 后台会话）',
      fPrompt: '任务说明',
      fPromptPh: '输入排查目标、报错堆栈或修改要求…',
      fSubmit: '启动线程',
      fCreating: '正在启动…',
      fCancel: '取消',
      fErrReq: '请填写标题与任务说明',
      libMem: '共享项目记忆 (Project Memory)',
      libSave: '保存并广播至 Worktree',
      libSaving: '保存中…',
      libReload: '重新读取',
      libSaved: '已保存并同步至活跃分支',
      libWt: '活跃 Git Worktree 分支',
      wtClean: '干净',
      wtCherryPicked: '已 cherry-pick',
      backThreads: '线程',
      syncCoord: '同步总控',
      syncTip: '将当前线程结论推送至总控会话',
      syncing: '同步中…',
      syncedOk: '✓ 已同步',
      syncNone: '已是最新',
      syncErr: '同步失败',
      popoutTip: '打开原生侧边会话标签页',
      sendTip: '发送追问 (Enter)',
      runningStateTip: '线程正在后台执行（输入内容可继续追问）',
      stopThreadTip: '停止当前运行中的线程',
      stoppingThreadTip: '正在停止线程…',
      stopThreadUnsupportedTip: '停止线程需要重载插件或窗口（点击查看说明）',
      stopThreadOk: '已发送停止指令，线程已停止',
      stopThreadAlreadyIdleOk: '线程已处于空闲状态',
      stopThreadErr: '停止线程失败',
      stopThreadUnsupportedErr:
        '当前常驻 Sidecar 后端版本滞后（缺少停止线程路由）。请在插件管理器中关闭再开启 APT，或重载 Antigravity 窗口生效。',
      briefTitle: '初始任务书',
      briefExpand: '展开全部',
      briefCollapse: '收起',
      briefCtx: '查看继承的项目记忆与分支规则',
      userExpand: (n) => `展开全部 (${n} 行) ▾`,
      userCollapse: '收起长文本 ▴',
      pendingSend: '已投递至后台线程…',
      sending: '正在投递…',
      waking: '正在唤醒后台线程…',
      thinkingOnly: '思考过程',
      thinkingLive: '正在思考…',
      taskResultFallbackTitle: '后台任务已完成',
      traceSummary: (total, parts) => `已执行 ${total} 步（${parts.join(' / ')}）`,
      traceCat: {
        read: '读取',
        search: '搜索',
        edit: '修改',
        cmd: '命令',
        mcp: '服务',
        tool: '工具',
      },
      composerPh: '输入追问或补充指令，输入 / 唤出指令与 Skill（Enter 发送）…',
      slashBtnTip: '点击插入 / 唤出指令与 Skill',
      slashMenuLoading: '正在扫描可用指令与 Skill…',
      slashMenuEmpty: '未找到匹配的指令或 Skill',
      slashGroupSkills: '可用 Skills',
      slashGroupHost: '主窗口命令（需在主窗口执行）',
      slashHostBadge: '主窗口',
      slashHostBadgeTip: '此命令需在左侧主窗口原生输入框执行',
      slashSkillChipLabel: '已激活 Skill',
      slashSkillClearTip: '取消已选 Skill',
      slashHostPopoutToast: (cmd) => `已复制 ${cmd} 并切至主窗口，请在主输入框粘贴发送`,
      slashHostCopiedToast: (cmd) => `已复制 ${cmd}，请在主窗口粘贴执行`,
      slashHostBannerTitle: (cmd) => `${cmd} 为主窗口专属命令`,
      slashHostBannerDesc:
        '内联预览无法直接触发宿主系统行为。建议复制后切至主窗口主输入框执行。',
      slashHostBannerSwitchBtn: '复制并切至主窗口',
      slashHostBannerSendPlainBtn: '仍作为纯文本发送',
      slashHostBannerCancelBtn: '取消',
      slashSourceLabels: {
        workspace: '工作区',
        plugin: '插件',
        global: '全局',
        builtin: '内置',
        host: '主窗口',
      },
      slashSendInvalidActionErr:
        'Sidecar 后端响应缺少发送确认，请在插件管理器重载 APT 或重载窗口。',
      modelSwitchTip: '切换下条消息使用的模型',
      modelPendingTip: '已选待生效 — 将在下条消息应用',
      modelPendingPillTag: '下条生效',
      modelPendingBannerFull: (live, next) => `当前 ${live} -> 下条消息将使用 ${next}`,
      modelPendingBannerCompact: (next) => `下条生效 -> ${next}`,
      modelResetBtn: '还原',
      modelResetAria: (live) => (live ? `还原为当前模型 (${live})` : '还原为当前模型'),
      modelMenuTitle: '模型',
      modelEffortTitle: '思考深度',
      modelBack: '返回',
      modelRunningHint: '线程正在运行 — 新模型将在下条消息生效',
      modelNextMsgHint: '将在下条消息生效',
      modelMenuCurrentBadge: '当前',
      modelMenuNextBadge: '下条',
      modelLoading: '正在加载模型列表…',
      modelEmpty: '暂无法获取实时模型列表',
      modelDefaultBadge: '默认',
      modelGroupModels: '可选模型',
      roleWorker: '工作线程',
      roleReadOnly: '只读排查',
      roleReview: '代码审查',
      readOnlyMode: '共享会话',
      justNow: '刚刚',
      justNowAgo: '刚刚',
      agoTime: (val, unit) => {
        const u =
          unit === 's' ? ' 秒前' : unit === 'm' ? ' 分钟前' : unit === 'h' ? ' 小时前' : ' 天前';
        return `${val}${u}`;
      },
      loadingChat: '正在读取会话记录…',
      emptyChat: '正在等待线程响应…',
      threadLoadErrTitle: '加载会话记录失败',
      threadLoadErrFallback: '暂时无法读取该线程消息，请点击重试。',
      threadLoadRetryBtn: '重试',
      settingsTip: '设置',
      settingsTitle: '设置',
      settingsTipWithUpdate: (ver) =>
        ver ? `设置 — 有新版本可用 (v${ver})` : '设置 — 有新版本可用',
      settingsTipReloadRequired: '设置 — 插件已更新，请重载生效',
      boardDriftPillLabel: '需重载',
      boardDriftPillTip: '检测到插件代码已更新，点击展开重载指引',
      boardDriftDetailsBtn: '查看详情',
      boardDriftCollapseTip: '收起为顶栏徽章',
      boardDriftBannerTitle: (mismatch, appliedVer) =>
        mismatch?.kind === 'stale_frontend'
          ? '侧边栏页面版本滞后，请重载插件或窗口'
          : appliedVer
            ? `已更新至 v${appliedVer}，请重载插件以生效`
            : mismatch?.kind === 'stale_backend'
              ? '侧边栏后端版本滞后，请重载插件'
              : mismatch?.reason === 'applied_update'
                ? '已应用插件更新，请重载以生效'
                : '检测到插件版本漂移，请重载以生效',
      boardDriftBannerDesc: (mismatch) => {
        const parts = [];
        if (
          mismatch?.startedVersion &&
          mismatch?.diskVersion &&
          mismatch.startedVersion !== mismatch.diskVersion
        ) {
          parts.push(`v${mismatch.startedVersion} -> v${mismatch.diskVersion}`);
        }
        const sSha = String(mismatch?.startedGitSha || '').trim();
        const dSha = String(mismatch?.diskGitSha || '').trim();
        if (sSha && dSha) {
          const sa = sSha.toLowerCase();
          const sb = dSha.toLowerCase();
          if (!sa.startsWith(sb) && !sb.startsWith(sa)) {
            parts.push(`${sSha} -> ${dSha}`);
          }
        }
        if (mismatch?.appliedBranchTransition) {
          parts.push(`分支 ${mismatch.appliedBranchTransition}`);
        }
        const files = Array.isArray(mismatch?.changedFiles)
          ? mismatch.changedFiles.filter(Boolean)
          : [];
        if (files.length > 0) {
          const preview =
            files.slice(0, 2).join(', ') +
            (files.length > 2 ? ` (+${files.length - 2})` : '');
          parts.push(preview);
        }
        const guide =
          mismatch?.kind === 'stale_frontend'
            ? '当前侧边栏页面仍停留在旧版本快照，请在插件管理器中关闭再开启 APT，或重载 Antigravity 窗口。'
            : '请在插件管理器中关闭再开启 APT，或重载 Antigravity 窗口。';
        return parts.length > 0 ? `${parts.join('；')} — ${guide}` : guide;
      },
      updateHdr: '版本与更新',
      updateInstallGit: 'Git 安装',
      updateInstallRelease: '发行版安装',
      updateChannelLabel: '跟踪渠道',
      updateChannelStable: '稳定版 (stable)',
      updateChannelDev: '先行版 (dev)',
      updateChannelHintStable: '跟踪 origin/main 分支与最新正式版（vX.Y.Z / stable）。',
      updateChannelHintDev: '跟踪 origin/dev 分支，抢先体验先行版与最新改进。',
      updateCurrentLabel: '当前版本',
      updateTargetLabel: '目标版本',
      updateBranchDetached: '游离 HEAD',
      updateBadgeChecking: '检查中…',
      updateBadgeAvailable: '有新版本',
      updateBadgeSwitch: '待切换渠道',
      updateBadgeUpToDate: '已是最新',
      updateBadgeDirty: '工作区未提交',
      updateBadgeOffline: '离线',
      updateBadgeUnchecked: '未检查',
      updateBehindCommits: (n) => `落后 ${n} 个提交`,
      updateAheadCommits: (n) => `领先 ${n} 个提交`,
      updateSwitchBranchHint: (cur, tgt) => `将从 ${cur || '游离 HEAD'} 切换至 ${tgt}`,
      updateCheckedAgo: (ago) => `上次检查：${ago}`,
      updateNotCheckedYet: '点击「检查更新」检测最新版本。',
      updateCheckBtn: '检查更新',
      updateCheckingBtn: '检查中…',
      updateApplyBtn: '一键更新',
      updateSwitchApplyBtn: '切换渠道并更新',
      updateApplyingBtn: '更新中…',
      updateReleaseBtn: '前往 GitHub Release ↗',
      updateReleaseNotesTitle: '更新日志',
      updateReleaseNotesLink: 'GitHub Release ↗',
      updateReleasePreBadge: '先行版',
      updateDirtyWarn: (n) =>
        `检测到本地插件目录存在 ${n} 处未提交修改。为防止覆盖本地改动，已禁用一键更新（绝不执行 git reset --hard）。请先提交或清理改动后重试。`,
      updateNonGitHint:
        '当前为非 Git 方式安装，不会修改本地文件；请前往 GitHub Release 下载最新版本。',
      updateReloadBanner: (ver) =>
        `已更新至 v${ver}，请在插件管理器中关闭再开启 APT 或重载 Antigravity 窗口生效。`,
      updateModalTitle: '确认更新插件',
      updateModalConfirm: '确认更新',
      updateModalNote:
        '仅在本地工作区干净时安全执行快进拉取（fast-forward），绝不强制重置改动。更新完成后请在插件管理器中关闭再开启 APT 或重载 Antigravity 窗口生效。',
      updateToastUpToDate: '已是最新版本',
      updateToastReloadRequired: '插件已更新，请重载插件或窗口生效',
      updateToastAvailable: (ver) => `发现新版本 v${ver}`,
      updateToastApplied: '已更新至新版本，请重载插件或窗口生效',
      updateToastCheckErr: '检查更新失败',
      updateToastApplyErr: '插件更新失败',
      apiTimeoutErr: (sec) => `请求超时（超过 ${sec} 秒），请稍后重试。`,
      apiHttpErr: (status) => `侧边栏服务请求失败（HTTP ${status}）`,
      apiInvalidJsonErr: '侧边栏后端返回了非 JSON 响应，请稍后重试或重载插件。',
      sidecarMismatchErr:
        '检测到插件后端进程版本滞后（缺少新接口路由）。请在插件管理器中关闭再开启 APT，或重载 Antigravity 窗口生效。',
      updateBadgeReloadRequired: '需重载插件',
      updateChannelMismatchHint:
        '后端进程版本滞后，重载插件或窗口前暂无法确认当前渠道状态。',
      updateBackendMismatchBanner: (startedVer, diskVer, detail = null) => {
        if (detail?.kind === 'stale_frontend') {
          const sSha = String(detail?.startedGitSha || '').trim();
          const dSha = String(detail?.diskGitSha || '').trim();
          const shaDiff =
            sSha &&
            dSha &&
            !sSha.toLowerCase().startsWith(dSha.toLowerCase()) &&
            !dSha.toLowerCase().startsWith(sSha.toLowerCase())
              ? `${sSha} -> ${dSha}`
              : '';
          if (startedVer && diskVer && startedVer !== diskVer) {
            const shaSuffix = shaDiff ? `（${shaDiff}）` : '';
            return `当前侧边栏页面（v${startedVer}）落后于已重启的后端 / 磁盘版本（v${diskVer}）${shaSuffix}。请在插件管理器中关闭再开启 APT，或重载 Antigravity 窗口生效。`;
          }
          if (shaDiff) {
            return `当前侧边栏页面（${sSha}）落后于已更新的后端 / 磁盘提交（${dSha}）。请在插件管理器中关闭再开启 APT，或重载 Antigravity 窗口生效。`;
          }
          if (detail?.reason === 'newer_backend_api') {
            return '检测到侧边栏后端已重启至更新的接口版本，当前已打开的页面仍停留在旧版本。请在插件管理器中关闭再开启 APT，或重载 Antigravity 窗口生效。';
          }
          return '检测到当前侧边栏页面版本滞后于已重启的后端进程。请在插件管理器中关闭再开启 APT，或重载 Antigravity 窗口生效。';
        }
        const files = Array.isArray(detail?.changedFiles)
          ? detail.changedFiles.filter(Boolean)
          : [];
        const filesPreview =
          files.length > 0
            ? `（${files.slice(0, 2).join(', ')}${files.length > 2 ? ` +${files.length - 2}` : ''}）`
            : '';
        if (startedVer && diskVer && startedVer !== diskVer) {
          return `当前常驻后端进程（v${startedVer}）落后于磁盘插件版本（v${diskVer}）${filesPreview}。请在插件管理器中关闭再开启 APT，或重载 Antigravity 窗口生效。`;
        }
        if (filesPreview) {
          return `检测到磁盘核心模块已更新${filesPreview}，当前常驻后端仍运行启动时旧代码。请在插件管理器中关闭再开启 APT，或重载 Antigravity 窗口生效。`;
        }
        return '检测到常驻 Sidecar 后端进程版本滞后于当前页面。请在插件管理器中关闭再开启 APT，或重载 Antigravity 窗口生效。';
      },
      settingsBack: '返回',
      settingsScopeGlobal: '全局默认',
      settingsScopeProject: '当前项目',
      settingsScopeKickerGlobal: '全局默认配置',
      settingsScopeKickerProject: '当前项目覆盖',
      settingsGlobalHint:
        '适用于所有项目（除非单个项目另有覆盖）。总控派发与「新建」线程未指定模型时将使用此默认配置。',
      settingsProjectHint: (proj) =>
        `仅对当前项目「${proj}」生效；选择「跟随全局默认」即可继承全局配置。`,
      settingsModelsHdr: '默认工作线程模型与执行引擎',
      settingsWorktreeLabel: '代码编辑 / Worktree 线程默认模型',
      settingsWorktreeDesc: '用于创建独立 Git Worktree 分支并修改代码的任务（createWorktree: true）。',
      settingsReadOnlyLabel: '只读排查 / 无 Worktree 线程默认模型',
      settingsReadOnlyDesc: '用于快速只读排查或非 Git 项目任务（createWorktree: false）。',
      settingsReviewLabel: '代码审查 / Review 线程默认模型',
      settingsReviewDesc:
        '用于代码审查与交叉评审线程（threadType: "review"，createWorktree: false）。',
      settingsFollowGlobal: (lbl) => `跟随全局默认 (${lbl})`,
      settingsSave: '保存设置',
      settingsSaving: '保存中…',
      settingsSavedToast: '设置已保存',
      settingsSaveErr: '保存设置失败',
      settingsResetGlobal: '恢复默认',
      settingsResetProject: '清除项目覆盖',
      settingsResetToast: '已恢复默认设置',
      settingsClearedProjectToast: '已清除当前项目覆盖',
      settingsEngineColLabel: '引擎',
      settingsModelColLabel: '模型',
      settingsTierColLabel: '档位',
      settingsTierDefault: '默认',
      settingsTierStandard: '标准',
      settingsTierNone: '—',
      settingsInheritOption: '跟随主会话模型 (inherit)',
      settingsInheritDraftOption: '跟随主会话模型 (尚无回合记录)',
      settingsInheritWithModel: (lbl) => `跟随主会话模型 (${lbl})`,
      settingsInheritShort: '跟随主会话模型',
      settingsInheritActiveNote: (model) =>
        `「跟随主会话模型」读取总控最近一次已执行回合的模型（当前：${model}）。在主窗口切换模型后，发送一条消息即可同步生效。`,
      settingsInheritDraftNote:
        '「跟随主会话模型」读取总控最近一次已执行回合的模型。当前尚无已执行回合记录（草稿态），在总控会话发送一条消息后即可同步；在此之前新建线程将安全回退至 Gemini Pro。',
      settingsRefreshModelsTip: '刷新模型列表与主会话模型',
      useSettingsDefault: (lbl) => `使用设置默认 (${lbl})`,
      usageTokensLabel: 'Tokens',
      usageCompactLine: '压缩线',
      usageCompacts: (n) => `${n} 次压缩`,
      usageDetailTip: (inp, out, cache) => `输入 ${inp} | 输出 ${out} | 缓存 ${cache}`,
      usageDurationLabel: '耗时',
      usageDurationTip: ({ total, turn, turns, created }) =>
        `累计 ${total} | 本轮 ${turn} | 共 ${turns} 轮${created ? ` | 创建于 ${created}` : ''}`,
      decisionsTitle: '待决策',
      decisionBadge: '待决策',
      decisionAutoTag: '自动提示',
      decisionToggleTip: '展开或收起待决策区',
      decisionDismissTip: '忽略此提醒',
      decisionThreadTip: (tid) => `定位到线程 ${tid}`,
      decisionWorking: '处理中…',
      decisionSentCoordToast: '已将决策发送给总控执行',
      decisionDismissedToast: '已忽略该待决策项',
      decisionActionErrToast: '执行决策操作失败',
      decisionAutoMergeTitle: '分支已就绪，待合入',
      decisionAutoMergeSummary: (title, branch, commits) =>
        `${title}${branch ? `（${branch}，+${commits} 次提交）` : `（+${commits} 次提交）`}`,
      decisionAutoMergeBtn: '合入目标分支',
      decisionAutoArchiveTitle: (isCherry) =>
        isCherry ? '已 cherry-pick 合入，待验收归档' : '已合入，待验收归档',
      decisionAutoArchiveSummary: (title, branch) => `${title}${branch ? `（${branch}）` : ''}`,
      decisionAutoArchiveBtn: '验收归档',
      decisionDismissBtn: '忽略',
      decisionCustomBtn: '其他指令',
      decisionCustomPlaceholder: '输入给总控的自定义指令…',
      decisionCustomSendBtn: '发送',
      decisionCustomEmptyToast: '请先输入自定义指令内容',
      decisionCustomSentToast: '已将自定义指令发送给总控',
      decisionCustomInputTip: '按 Enter 发送，按 Esc 收起',
      decisionCustomUnsupportedErr: '当前侧边栏后台版本过旧，请重载后再发送自定义指令',
      decisionCustomTooLongToast: (max) => `自定义指令长度不能超过 ${max} 个字符`,
      decisionAlreadyResolvedToast: '该待决策项已被处理',
      memThinIndexTitle: '常驻薄索引 (Thin Index)',
      memTopicsTitle: '按需专题知识库',
      memNewTopicBtn: '+ 新建专题',
      memBackIndexBtn: '← 返回薄索引',
      memDeleteTopicBtn: '删除',
      memEditTopicBtn: '编辑',
      memTopicIdLabel: '专题 ID (kebab-case)',
      memTopicTitleLabel: '专题名称',
      memTopicKeywordsLabel: '触发关键词 / 涉及路径（逗号分隔）',
      memTopicSummaryLabel: '一句话摘要',
      memTopicIdPh: '如 ls-rpc、sidecar-ui',
      memTopicTitlePh: '如 Sidecar 看板与前端约束',
      memTopicKeywordsPh: 'sidecars/threads/, app.js, DOM',
      memTopicSummaryPh: '展示在薄索引表中的简明摘要',
      memNewTopicBadge: '新建专题',
      memEditingTopicBadge: (id) => `专题: ${id}`,
      memDirtyTag: '未保存',
      memSaveTopicBtn: '保存专题并同步索引',
      memTopicSavedToast: (id) => `已保存专题 ${id} 并广播至活跃分支`,
      memTopicDeletedToast: (id) => `已删除专题 ${id} 并更新薄索引`,
      memTopicEmptyErr: '请输入合法的小写 kebab-case 专题 ID（例如 ls-rpc）',
      memTopicExistsErr: (id) => `专题「${id}」已存在，请更换其他 ID 或直接编辑已有专题`,
      memSaveErrToast: '保存记忆失败',
      memUnsupportedErr: '当前侧边栏后台版本过旧，请重载后再管理专题知识库',
      memTopicsEmpty: '暂无按需专题文件。将各模块细节拆分至专题，可保持薄索引精炼并降低子线程上下文开销。',
      memSizeTag: (lines, bytes) => {
        const kb = bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`;
        return `${lines}行 / ${kb}`;
      },
      memBudgetWarnText: (lines, maxLines, bytes, maxBytes) => {
        const limLines =
          Number.isFinite(Number(maxLines)) && Number(maxLines) > 0 ? Number(maxLines) : 60;
        const limBytes =
          Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : 4096;
        const limKbNum = limBytes / 1024;
        const limKb = Number.isInteger(limKbNum) ? `${limKbNum} KB` : `${limKbNum.toFixed(1)} KB`;
        const hasBytes =
          bytes !== undefined &&
          bytes !== null &&
          Number.isFinite(Number(bytes)) &&
          Number(bytes) >= 0;
        const sizePart = hasBytes ? ` / ${(Number(bytes) / 1024).toFixed(1)} KB` : '';
        return `当前薄索引已达 ${lines} 行${sizePart}（建议 <= ${limLines} 行且 <= ${limKb}），建议将模块细节拆分至专题知识库以减少上下文膨胀。`;
      },
      memMigrateTitle: '升级为双层知识库（无损）',
      memMigrateDesc: (lines, legacyId) =>
        `当前 project-memory.md 已达 ${lines} 行且尚未拆分专题。可发给总控按模块语义拆分，或先零 Token 纯本地备份至「${legacyId}」并重置为空白薄索引模板。`,
      memMigrateSplitBtn: '发给总控智能拆分',
      memMigrateArchiveBtn: (legacyId) => `纯本地归档至 ${legacyId}`,
      memModalDelTitle: '删除知识专题',
      memModalDelWarn: (id) =>
        `将永久删除 .agents/memory/${id}.md，自动移除薄索引表中对应行，并同步清理活跃 Worktree 副本。`,
      memModalDelConfirm: '确认删除专题',
      memModalArchiveTitle: '纯本地无损归档并重置薄索引',
      memModalArchiveWarn: (legacyId) =>
        `纯本地零 Token 操作：系统会将当前完整 project-memory.md 原样无损备份至 .agents/memory/${legacyId}.md（绝不覆盖已有专题），并将 project-memory.md 重置为空白薄索引模板，不会调用 AI 按模块拆解专题。如需 AI 按模块语义提炼，请改选「发给总控智能拆分」，或在归档完成后点击 ${legacyId} 专题卡片上的「智能拆分」按钮。`,
      memModalArchiveConfirm: '本地备份并重置模板',
      memModalSplitTitle: '发给总控智能拆分记忆',
      memModalSplitWarn:
        '将向当前活跃项目总控发送结构化整理指令，由总控按模块语义将超长 project-memory.md 拆分为专题文件并精简薄索引。',
      memModalSplitConfirm: '发送给总控',
      memLegacySplitBtn: '智能拆分',
      memLegacySplitBtnTip: (id) =>
        `发给总控将归档专题 ${id} 智能拆分为按需专题并自动清理旧归档`,
      memModalLegacySplitTitle: '发给总控智能拆分归档专题',
      memModalLegacySplitWarn: (id) =>
        `将向当前活跃总控发送结构化整理指令：阅读 .agents/memory/${id}.md，按业务模块拆分为多个按需专题并精炼常驻薄索引（<= 60 行 / ~4KB），核验无信息遗漏后自动删除旧归档 ${id}.md。`,
      memModalLegacySplitConfirm: '发给总控拆分',
      memLegacySplitSentToast: (id) => `已向总控发送「${id}」智能拆分指令`,
      memLegacySplitNeedCoordErr: '请先绑定当前项目的活跃总控会话，再执行智能拆分。',
      memLegacySplitUnsupportedErr: '旧归档专题智能拆分需要重载 Sidecar 后台服务后方可使用。',
      memArchiveSuccessToast: (id) => `已纯本地归档至 ${id} 并重置薄索引模板`,
      memSplitSentToast: '已向总控发送智能拆分指令',
      memMigrateErrToast: '记忆升级操作失败',
      decisionAutoStallTitle: '线程疑似停滞，待核查',
      decisionAutoStallSummary: (title, dur) => `${title}（已停滞约 ${dur}）`,
      decisionAutoStallInspectBtn: '唤醒总控核查',
      decisionAutoStallSnoozeBtn: '暂缓',
      wdPatrolBtn: '巡检',
      wdPatrolStalledBtn: (n) => `疑似停滞 ${n}`,
      wdPatrolOffBtn: '巡检已关',
      wdPatrolBusy: '巡检中…',
      wdPatrolClockAgo: (clock, ago) => `${clock}（${ago}）`,
      wdPatrolTip: (enabled, lastPatrol, thrMin, intervalSec = 30) => {
        const sec = Math.max(1, Math.round(Number(intervalSec) || 30));
        return enabled
          ? `看门狗运行中（每 ${sec} 秒巡检，停滞阈值 ${thrMin} 分钟，上次巡检：${lastPatrol}），点击立即巡检`
          : `看门狗已关闭（上次巡检：${lastPatrol}），点击执行单次手工巡检`;
      },
      wdPatrolOkToast: (checked, stalled) =>
        stalled > 0
          ? `巡检完成：发现 ${stalled} 个疑似停滞（共查 ${checked} 个）`
          : `巡检完成：${checked} 个活跃线程状态正常`,
      wdPatrolSkippedToast: '当前无活跃线程，已跳过巡检',
      wdPatrolErrToast: '看门狗巡检失败',
      wdStalledBadge: '疑似停滞',
      wdSnoozedBadge: '已暂缓巡检',
      wdStallDetail: (dur, deferred) =>
        deferred
          ? `已无进展约 ${dur}（总控执行中，告警已排队）`
          : `已无进展约 ${dur}`,
      wdSnoozeDetail: (rem) => `已暂缓看门狗巡检（剩余约 ${rem}）`,
      wdWakeBtn: '立即唤醒检查',
      wdWakingBtn: '检查中…',
      wdSnoozeBtn: (min) => `暂缓 ${min}m`,
      wdUnsnoozeBtn: '恢复巡检',
      wdWakeSentToast: '已唤醒总控核查该线程',
      wdWakeDeferredToast: '总控正在执行中，告警已排队待空闲投递',
      wdWakeHealthyToast: '该线程当前状态正常，未检测到停滞',
      wdSnoozedToast: (min) => `已暂缓巡检 ${min} 分钟`,
      wdUnsnoozedToast: '已恢复该线程看门狗巡检',
      wdSnoozeErrToast: '更新暂缓状态失败',
      wdUnsupportedErr: '当前侧边栏后端版本过旧，请重载后再使用看门狗巡检',
      wdHdr: '后台看门狗巡检',
      wdBadgeOn: '运行中',
      wdBadgeOff: '已关闭',
      wdBadgeReload: '需重载',
      wdEnabledLabel: '自动卡死巡检',
      wdEnabledFollow: (onOff) => `跟随全局 (${onOff})`,
      wdEnabledOn: '开启',
      wdEnabledOff: '关闭',
      wdDescGlobal:
        '在 Sidecar 后台按项目独立巡检（零空转 Token），总控执行中时自动延后投递不打断主会话。',
      wdDescProject: (proj) =>
        `仅覆盖项目「${proj}」的看门狗巡检配置；数值项留空表示继承全局默认。`,
      wdIntervalLabel: '巡检间隔 (秒)',
      wdStallLabel: '停滞阈值 (分钟)',
      wdBgTaskLabel: '后台任务阈值 (分钟)',
      wdMismatchLabel: '状态错配宽限 (分钟)',
      wdCooldownLabel: '告警冷却 (分钟)',
      wdEscalatedLabel: '阶梯退避冷却 (分钟)',
      wdSaveBtn: '保存看门狗',
      wdSavingBtn: '保存中…',
      wdResetGlobalBtn: '恢复默认',
      wdResetProjectBtn: '清除项目覆盖',
      wdPatrolNowBtn: '立即巡检',
      wdSavedToast: '看门狗配置已保存',
      wdResetToast: '已恢复看门狗默认配置',
      wdClearedProjToast: '已清除当前项目看门狗覆盖',
      wdSaveErr: '保存看门狗配置失败',
      wdMetaParts: (source, lastPatrol, stalledCount, intervalSec = 30) => {
        const sec = Math.max(1, Math.round(Number(intervalSec) || 30));
        const items = [
          { kind: 'source', text: String(source || '') },
          { kind: 'interval', text: `每 ${sec} 秒巡检` },
          { kind: 'patrol', text: `上次巡检：${lastPatrol}` },
        ];
        if (stalledCount > 0) items.push({ kind: 'stalled', text: `疑似停滞：${stalledCount}` });
        return items.filter((item) => item.text);
      },
      wdMetaLine: (source, lastPatrol, stalledCount, intervalSec = 30) => {
        const sec = Math.max(1, Math.round(Number(intervalSec) || 30));
        return `${source}，每 ${sec} 秒巡检，上次巡检：${lastPatrol}${stalledCount > 0 ? `，疑似停滞：${stalledCount}` : ''}`;
      },
      wdSourceProject: '当前项目覆盖',
      wdSourceGlobal: '全局默认',
      wdNeverPatrolled: '尚未巡检',
      batchArchiveBtnCount: (k) => `一键归档 (${k})`,
      batchArchiveBtnEmpty: '一键归档',
      batchArchiveReadyTip: (k, ids) =>
        `通知总控批量归档 ${k} 个已合入且干净的可归档 Worktree${ids ? `（${ids}）` : ''}`,
      batchArchiveEmptyTip: '当前暂无已合入且干净的可归档 Worktree',
      batchArchiveNoCoordTip: '请先绑定项目总控会话后再触发批量归档',
      batchArchiveUnsupportedTip: '侧边栏后端版本过旧，请重载插件或窗口后再使用一键归档',
      batchArchiveUnsupportedErr:
        '当前常驻 Sidecar 后端版本滞后（缺少批量归档路由）。请在插件管理器中关闭再开启 APT，或重载 Antigravity 窗口生效。',
      batchArchiveModalTitle: '批量归档可归档 Worktree',
      batchArchiveModalHeadline: (k) =>
        `已检测到 ${k} 个已合入且工作树干净的 Worktree，确认交由总控主会话批量归档清理：`,
      batchArchiveModalSafePill: '仅清理干净且已合入',
      batchArchiveModalNotice:
        '安全保障：运行中、有未提交改动或仍有未合入提交的 Worktree 均不受影响；确认后服务端将再次实时核验干净与合入状态，并通知总控主会话逐一安全清理 Worktree 与分支。',
      batchArchiveModalConfirm: (k) => `确认交由总控归档 (${k})`,
      batchArchiveModalWorking: '通知总控中…',
      batchArchiveSentToast: (k) => `已通知总控归档 ${k} 个可归档 Worktree`,
      batchArchiveErrToast: '批量归档请求失败',
      fEngineLabel: '执行引擎',
      fEngineAgy: 'Antigravity',
      fEngineCodex: 'Codex CLI',
      codexBadgeLabel: 'Codex',
      codexRoleLabel: 'Codex CLI',
      codexHdr: 'Codex CLI 外部执行引擎',
      codexBadgeReady: '已就绪',
      codexBadgeUnauth: '需登录',
      codexBadgeMissing: '未安装',
      codexBadgeReload: '需重载',
      codexCliLabel: '程序',
      codexAuthLabel: '登录状态',
      codexBinMissing: '未检测到 Codex CLI',
      codexAuthOk: (mode) => (mode ? `已登录 (${mode})` : '已登录'),
      codexAuthMissing: '尚未登录 — 请先在终端运行 `codex login`',
      codexPathLabel: '自定义 CLI 路径覆写（可选）',
      codexPathPh: '留空则自动探测 PATH / npm shim / 本地安装路径',
      codexPathDesc:
        '留空时按配置路径、PATH、npm 全局 shim（静态解析，禁用 shell 执行）与桌面端路径依次发现。',
      codexDefaultEnginesLabel: '按线程类型配置默认执行引擎',
      codexEngWorktree: '代码开发',
      codexEngReadOnly: '只读排查',
      codexEngReview: '代码审查',
      codexEngFollowGlobal: (eng) => `跟随全局 (${eng})`,
      codexConfigTomlLabel: '跟随 Codex config.toml',
      codexDefaultModelAuto: (lbl) => (lbl ? `跟随 Codex 配置 (${lbl})` : '跟随 Codex config.toml'),
      codexEffortFollowConfig: '自动（按模型默认）',
      codexCatalogSrcCache: 'models_cache.json',
      codexCatalogSrcBundled: 'CLI 内置目录',
      codexCatalogSrcConfig: 'config.toml',
      codexModeRowDesc: (effLbl, srcLabel) =>
        `Codex CLI (${effLbl})${srcLabel ? ` | 离线目录：${srcLabel}` : ''}`,
      codexSandboxGrp: 'Worktree 沙盒策略',
      codexSandboxFollow: (sb) => `跟随全局 (${sb})`,
      codexSandboxWorkspace: 'workspace-write',
      codexSandboxDanger: 'danger-full-access',
      codexSandboxDesc:
        '代码开发线程默认使用 workspace-write（全自动免审批）；只读排查与代码审查线程固定锁定为 read-only。',
      codexSaveBtn: '保存 Codex 设置',
      codexSavingBtn: '保存中…',
      codexResetGlobalBtn: '恢复默认',
      codexResetProjectBtn: '清除项目覆盖',
      codexInstallBtn: '一键安装',
      codexCopyLoginBtn: '复制 `codex login`',
      codexCopiedCmdToast: '命令已复制到剪贴板',
      codexSettingsBtn: '前往设置',
      codexDrawerMissingWarn:
        '当前主机未安装 Codex CLI。可点击「一键安装」自动配置，或在设置页填写本地可执行路径。',
      codexDrawerUnauthWarn:
        'Codex CLI 已安装但尚未登录。派发任务前请先在终端运行 `codex login`。',
      codexUnsupportedHint:
        '当前 Sidecar 后端版本尚未加载 Codex CLI 引擎能力，请重载窗口后再试。',
      codexSavedToast: 'Codex 设置已保存',
      codexResetToast: '已恢复 Codex 默认设置',
      codexClearedProjToast: '已清除当前项目 Codex 覆盖',
      codexSaveErr: '保存 Codex 设置失败',
      codexDangerModalTitle: '确认开启高权限沙盒 (danger-full-access)？',
      codexDangerModalWarn:
        '风险提示：danger-full-access 会解除工作区写入隔离，允许 Codex 对本机文件系统和外部命令执行无沙盒保护的操作。仅在明确需要跨目录或无沙盒能力时启用，常规任务请使用 workspace-write。',
      codexDangerModalConfirm: '确认开启高权限',
      codexInstallModalTitle: '一键安装 Codex CLI (@openai/codex)',
      codexInstallModalInfo: (cmd) =>
        `将通过固定安全参数执行（禁用 shell 拼接）：${cmd}`,
      codexInstallModalConfirm: '立即安装',
      codexInstallWorking: '正在安装…',
      codexInstallSuccessToast: 'Codex CLI 安装成功',
      codexInstallNeedsLoginToast: '安装成功！请继续在终端运行 `codex login` 完成登录',
      codexInstallStalePathWarn: (p) =>
        `全局 Codex CLI 已安装，但设置的覆盖路径 "${p}" 不存在；请到设置中清空自定义路径。`,
      codexInstallNoNpmErr:
        '当前主机未检测到 npm。请先从官网安装 Node.js (nodejs.org)，再执行 npm install -g @openai/codex。',
      codexInstallInvalidActionErr:
        '安装异常：后端未返回预期的 action="codex_install" 校验标记。',
      codexCopyBtn: '复制命令',
      codexCopyDoneBtn: '已复制',
      codexRunningPlaceholder: '当前回合运行中，请先停止或等待完成后追问…',
      codexRunningFollowUpWarn: '当前回合运行中，请先停止或等待完成后追问',
      codexSendWorktreeRemovedErr:
        '该线程的隔离 Worktree 已清理，禁止直接写入主仓，请新建 Worktree 线程',
      stError: '异常',
      errBadgeLabel: '异常退出',
      subErrorDefault: 'Codex 进程异常退出（点击预览查看详情）',
      traceExitCode: (code) => `退出码 ${code}`,
      traceMoreFiles: (n) => `另有 ${n} 个文件`,
      traceDiffLabel: '变更补丁',
      codexResumeBtn: '复制 resume',
      codexResumeBtnTip: (sid) =>
        sid
          ? `复制恢复命令: codex resume ${sid}`
          : '尚无 Codex 会话 ID，重试或首轮启动后自动生成',
      codexResumeCopiedToast: '已复制 `codex resume` 恢复命令',
      codexResumeMissingToast: '尚无 Codex 会话 ID，请先重试或完成首轮启动',
      codexSandboxTitle: (mode) => `Codex 沙盒策略: ${mode}`,
      slashCodexEmptyHint: '未匹配到 Codex 可用的项目技能（已过滤宿主专用命令）',
      extCodexSecTitle: '外部原生 Codex 会话',
      extCodexReadOnlyBadge: '只读',
      extCodexExternalBadge: '外部 Codex',
      extCodexOriginRepo: '主仓',
      extCodexOriginWorktree: 'Worktree',
      extCodexPreviewBtn: '只读预览',
      extCodexRefreshBtn: '刷新',
      extCodexRefreshTip: '扫描当前项目的外部 ~/.codex/sessions 会话',
      extCodexToggleTip: '展开或收起外部原生 Codex 会话',
      extCodexLoading: '正在扫描外部 Codex 会话…',
      extCodexEmpty: '当前项目暂无未托管的外部原生 Codex 会话。',
      extCodexLoadErr: '扫描外部 Codex 会话失败',
      extCodexRetryBtn: '重试',
      extCodexMetaReadOnlyNotice:
        '外部原生 Codex CLI 会话只读预览（不触发执行、不修改任何状态）',
      extCodexFooterNotice:
        '只读模式 — 如需继续对话，请复制上方 codex resume 命令在终端恢复。',
      extCodexTruncatedHint: (shownMb, totalMb) =>
        `仅展示首尾约 ${shownMb}MB（总大小 ${totalMb}MB）`,
      extCodexRefreshDetailTip: '刷新该外部会话的只读时间线',
      extCodexCopyPathBtn: '目录',
      extCodexLocalArchiveBadge: '仅本地归档',
      extCodexLocalArchiveBadgeTip:
        '对话内容只读；归档仅在 APT 本地可逆收纳，不会修改或删除 ~/.codex/ 原生文件。',
      extCodexViewActive: '活跃',
      extCodexViewArchived: '已归档',
      extCodexArchivedBadge: '已归档',
      extCodexArchivedLoading: '正在加载已归档的外部 Codex 会话…',
      extCodexArchivedEmpty: '当前项目暂无已归档的外部 Codex 会话。',
      extCodexMissingOnDiskBadge: '原文件缺失',
      extCodexMissingOnDiskTip:
        '磁盘上的原始 rollout JSONL 文件已移动或删除，仅保留 APT 本地归档快照（可恢复移除归档标记）。',
      extCodexArchiveBtn: '归档',
      extCodexArchiveBtnTip: '仅在 APT 本地可逆软归档（不会修改或删除 ~/.codex/ 原文件）',
      extCodexBatchArchiveBtn: (n) => `全部归档 (${n})`,
      extCodexBatchArchiveTip: '将当前项目的活跃外部 Codex 会话批量在 APT 本地软归档',
      extCodexUnarchiveBtn: '恢复',
      extCodexUnarchiveBtnTip: '无损恢复至外部 Codex 活跃列表',
      extCodexBatchUnarchiveBtn: (n) => `全部恢复 (${n})`,
      extCodexBatchUnarchiveTip: '一键无损恢复当前项目全部已归档外部 Codex 会话',
      extCodexArchiveModalTitleSingle: '归档外部 Codex 会话',
      extCodexArchiveModalTitleBatch: '批量归档外部 Codex 会话',
      extCodexArchiveModalHeadlineBatch: (n) =>
        `确认在本地归档当前项目的 ${n} 个活跃外部 Codex 会话？`,
      extCodexLocalArchivePill: '仅 APT 本地可逆软归档',
      extCodexArchiveModalNotice:
        '此操作仅在 APT 自有本地状态中记录可逆归档标记，随时可在已归档视图中无损恢复，绝不会修改、移动或删除 ~/.codex/ 下的原生文件或数据库。',
      extCodexArchiveModalConfirmSingle: '确认本地归档',
      extCodexArchiveModalConfirmBatch: (n) => `确认全部归档 (${n})`,
      extCodexArchiveModalOverflow: (n) => `另有 ${n} 个外部 Codex 会话`,
      extCodexArchiveSuccessSingleToast: '已在 APT 本地归档（未改动 ~/.codex/ 原文件）',
      extCodexArchiveSuccessBatchToast: (n) => `已在 APT 本地批量归档 ${n} 个外部 Codex 会话`,
      extCodexUnarchiveSuccessSingleToast: '已无损恢复至外部 Codex 活跃列表',
      extCodexUnarchiveSuccessBatchToast: (n) => `已无损恢复 ${n} 个外部 Codex 会话`,
      extCodexArchiveErrToast: '归档外部 Codex 会话失败',
      extCodexUnarchiveErrToast: '恢复外部 Codex 会话失败',
      extCodexArchiveUnsupportedErr: '外部 Codex 归档需要重载侧边栏后端插件（API rev 19）。',
      extCodexMetaLocalArchiveNotice:
        '外部原生 Codex CLI 会话只读预览（本地归档不修改 ~/.codex/ 原文件）',
      boardConflictPillLabel: '双装冲突',
      boardConflictPillTip: '检测到重复安装的 APT / project-threads 插件副本，点击展开说明',
      boardConflictInspectBtn: '查看详情',
      boardConflictCollapseTip: '收起为顶栏徽章',
      boardConflictBannerTitle: (guard) =>
        guard?.severity === 'warning'
          ? '检测到 ~/.gemini/config/plugins 下存在重复插件目录'
          : '检测到双装插件冲突（apt 与 project-threads 并存）',
      boardConflictBannerDesc: (guard) => {
        const count = Array.isArray(guard?.conflicts) ? guard.conflicts.length : 0;
        const firstPath = guard?.conflicts?.[0]?.dirPath || '';
        return firstPath
          ? `发现 ${count} 个多余副本（${firstPath}）。请前往设置查看路径并复制手动卸载命令。`
          : '检测到多份 APT / project-threads 插件目录，请前往设置查看并手动清理多余副本。';
      },
      installGuardCardTitle: (guard) =>
        guard?.status === 'legacy_dir_inplace'
          ? '原地升级目录提示（plugins/project-threads）'
          : '插件双装冲突检查',
      installGuardBadgeCritical: '存在冲突',
      installGuardBadgeWarning: '多余目录',
      installGuardBadgeInfo: '目录提示',
      installGuardDualDesc:
        '检测到 config/plugins 下并存多份 APT / project-threads 副本。为避免 MCP 与 Hook 重复触发，请确认无需保留后手动删除多余目录并重载 Antigravity 窗口。',
      installGuardInplaceDesc:
        '当前通过原地升级在 config/plugins/project-threads 目录正常运行 APT v2.0；功能不受影响，方便时可手动重装或规范为 config/plugins/apt 目录。',
      installGuardTagCurrent: '当前运行',
      installGuardTagEnabled: '已启用',
      installGuardTagDisabled: '已禁用',
      installGuardTagUnknown: '默认启用',
      installGuardCopyCmdBtn: '复制清理命令',
      installGuardCopiedToast: '已复制清理命令，请在终端手动执行并重载 Antigravity 窗口',
      migrationNoticeTitle: '已从 Project Threads v1.x 无损迁移至 APT v2.0',
      migrationNoticeDesc:
        '运行状态已原子迁移至 APT。当前总控会话绑定的旧 MCP 名称 project-threads_coordinator 已更名为 apt_coordinator，可切换新总控或永久关闭此提示。',
      migrationSwitchBtn: '切换总控',
      migrationDismissBtn: '永久关闭',
      migrationDismissErr: '关闭迁移提示失败',
      migrationDismissUnsupportedErr:
        '当前 Sidecar 后端版本滞后（缺少迁移提示关闭路由）。请在插件管理器中关闭再开启 APT，或重载 Antigravity 窗口生效。',
      boardInitErrTitle: '暂未获取到项目看板状态',
      boardInitErrDesc: '侧边栏状态同步超时或暂时不可用，后台服务可能仍在恢复连接。',
      boardInitErrReasonLabel: (msg) => `原因：${msg}`,
      boardInitErrFallback: '侧边栏连接超时或返回异常',
      boardInitRetryBtn: '立即重试',
      boardInitRetryingBtn: '重试中…',
    },

    'zh-TW': {
      panelTitle: 'APT',
      liveOk: '即時',
      liveStale: '重新連線',
      liveTipOk: '自動即時同步',
      liveTipStale: '正在重新連線側邊欄服務…',
      tabThreads: '執行緒',
      tabLibrary: '知識庫',
      tabArchived: '已封存',
      newBtn: '新增',
      drawerTitle: '新增背景工作執行緒',
      closeTip: '關閉',
      bindBtn: '綁定總控',
      boundToast: '已綁定總控會話',
      coordCalmBtn: '總控會話',
      coordJumpBtn: '← 回到總控',
      coordJumpTip: '將左側主視窗切回總控會話',
      coordCardOpen: '開啟總控 ↗',
      coordCardBack: '← 切回總控',
      coordSwitchBtn: '切換總控',
      coordSwitchThisBtn: '換綁目前',
      coordSwitchTip: '切換或換綁目前專案的總控會話',
      coordSwitchThisTip: '將目前主視窗會話設為新總控（自動遷移活躍執行緒）',
      rebindModalTitle: '切換專案總控會話',
      rebindModalOldLabel: '原總控會話',
      rebindModalNewLabel: '新總控會話',
      rebindModalUnselected: '請選擇或輸入會話 ID',
      rebindModalSelectLabel: '選擇本專案會話',
      rebindModalSelectPlaceholder: '請選擇本專案已有會話…',
      rebindModalSelectManual: '手動輸入目標會話 ID…',
      rebindModalInputLabel: '目標會話 ID',
      rebindModalInputPh: '輸入或貼上新總控會話 UUID…',
      rebindModalCurrentTag: '目前主視窗',
      rebindModalRetiredTag: '已退場',
      rebindModalHostHint: '已自動預填目前主視窗會話，確認即可一鍵換綁。',
      rebindModalOnOldCoordHint:
        '目前主視窗仍停留在原總控會話。如需建立乾淨總控，請直接點擊下方「一鍵新建總控會話並切換」；或先在左側新建/開啟另一個對話後再點「換綁目前」。',
      rebindModalOnWorkerHint:
        '目前主視窗正在檢視工作執行緒，工作執行緒不能綁定為總控。可直接點擊下方「一鍵新建總控會話並切換」，或從列表選擇其他專案會話。',
      rebindModalNoHostHint:
        '可點擊下方「一鍵新建總控會話並切換」建立新總控，或從本專案已有會話中選擇 / 貼上目標會話 UUID。',
      rebindCreateBoxTitle: '快捷操作：建立乾淨總控會話',
      rebindCreateBoxDesc:
        '將在目前專案自動建立空白新會話，遷移所有活躍工作執行緒，並自動將左側主視窗切換過去。',
      rebindCreateBtn: '+ 一鍵新建總控會話並切換',
      rebindCreateWorking: '正在建立並切換…',
      rebindCreateSuccessToast: (n) =>
        n > 0 ? `已新建總控會話並切換（遷移 ${n} 個活躍執行緒）` : '已新建總控會話並切換',
      rebindCreateErrToast: '建立並切換總控失敗',
      rebindCreateUnsupportedErr: '背景服務版本較舊，請重載外掛面板後再試。',
      rebindCandidatesLoading: '正在檢索本專案可用會話…',
      rebindCandidatesEmptyWithCreate:
        '目前專案下暫無其他非工作執行緒會話。建議直接點擊上方「一鍵新建總控會話並切換」，或先新建對話後再點「換綁目前」。',
      rebindCandidatesEmptyLegacy:
        '目前專案下暫無其他非工作執行緒會話。請先在左側主視窗新建一個對話再點「換綁目前」，或在下方貼上目標會話 UUID。',
      rebindModalMigratePill: (n) =>
        n > 0 ? `將同步遷移 ${n} 個活躍執行緒` : '目前無待遷移活躍執行緒',
      rebindModalNotice:
        '本專案下未封存的活躍執行緒回呼將自動改綁至新總控，原總控將標記退場保護；已封存執行緒與其他專案不受影響。',
      rebindModalConfirm: '確認切換',
      rebindModalSwitching: '切換中…',
      rebindErrEmpty: '請輸入或選擇目標會話 ID。',
      rebindErrInvalidFormat:
        '會話 ID 格式無效：不能包含空白或換行，且長度不超過 200。請勿填寫會話標題，可點擊上方一鍵新建總控、從列表選擇或貼上純 UUID。',
      rebindErrSame: '目標會話已是目前活躍總控。',
      rebindErrWorker: '不能將工作執行緒（Worker Thread）綁定為專案總控。',
      rebindErrToast: '切換總控失敗',
      rebindSuccessToast: (n) =>
        n > 0 ? `已切換總控（遷移 ${n} 個活躍執行緒）` : '已切換專案總控',
      switchedCoordToast: '已切回總控會話',
      kickerCoord: '總控會話',
      kickerProject: '目前專案',
      defaultProjTitle: '目前專案',
      triageStats: {
        waiting: '個待你確認',
        working: '個執行中',
        idle: '個已就緒',
        empty: '目前尚無活躍執行緒',
        joinSep: '，',
      },
      triageSummary: (w, r, i) => {
        const parts = [];
        if (w > 0) parts.push(`${w} 個待你確認`);
        if (r > 0) parts.push(`${r} 個執行中`);
        if (i > 0) parts.push(`${i} 個已就緒`);
        return parts.length ? parts.join('，') : '目前尚無活躍執行緒';
      },
      sortPriority: '依狀態',
      sortRecent: '依最新',
      cardRunning: '執行中',
      secThreads: '工作執行緒',
      threadsToggleTip: '展開或收起工作執行緒',
      threadsToggleAria: (n) => `工作執行緒 (${n})，展開或收起`,
      stRunning: '執行中',
      stConfirm: '待確認',
      stReview: '待審閱',
      stReady: '已就緒',
      nowLabel: '目前',
      waitLabel: '待辦',
      statusLabel: '狀態',
      foldTip: '展開或收起步驟詳情',
      tasksHdrHtml: (done, total) => `<b>${done} / ${total}</b> 個執行緒已就緒`,
      waitingChip: (n) => `${n} 待確認`,
      subheadWaiting: (n) => `待你確認 ${n}`,
      subheadCompleted: (n) => `已完成 / 閒置 ${n}`,
      subheadRecent: (n) => `最近活躍 ${n}`,
      subheadArchived: (n) => `已封存 ${n}`,
      subWaitingConfirm: '等待你確認方案或結果',
      subWaitingReview: '已完成，待你審閱',
      subWaitingReviewPrimary: '已完成',
      subWaitingReviewAction: '待你審閱',
      inlineMetaJoinSep: '，',
      subWorkingDefault: '正在分析與處理…',
      subSyncedCoord: '已同步至總控',
      subIdleReady: '已就緒',
      subCommits: (n) => `+${n} 次提交`,
      subDirty: (n) => `${n} 處修改`,
      toolVerb: {
        read: '讀取',
        edit: '修改',
        cmd: '執行',
        search: '搜尋',
        mcp: '呼叫',
        focus: '',
        other: '執行',
      },
      traceVerb: {
        analyzing: '正在分析',
        analyzed: '已分析',
        editing: '正在修改',
        edited: '已修改',
        runningCmd: '正在執行',
        ranCmd: '已執行',
        searching: '正在搜尋',
        searched: '已搜尋',
        calling: '正在呼叫',
        called: '已呼叫',
        using: '正在使用',
        used: '已使用',
      },
      fmtDuration: (m, s) => (m > 0 ? (s > 0 ? `${m}分${s}秒` : `${m}分`) : `${s}秒`),
      workedFor: (dur) => `已執行 ${dur}`,
      thoughtFor: (dur) => `已思考 ${dur}`,
      stepsUnit: (n) => `${n} 步`,
      actMarkReadTip: '標記為已審閱',
      markedReadToast: '已標記為已閱',
      actOpenNative: '開啟會話',
      actPopoutMain: '主視窗開啟 ↗',
      actPreview: '內嵌預覽',
      actFolder: '目錄',
      actCopyPath: '複製路徑',
      actOpenThread: '開啟會話',
      actArchive: '封存',
      actCleanWt: '清理 Worktree',
      actCleanWtTip: '移除殘留的 Git Worktree 目錄與已合併分支',
      copiedPath: '已複製路徑',
      copiedCode: '已複製',
      copyBtn: '複製',
      archivedToast: '已封存',
      archivedWtAndBranchToast: '已封存，已清理 Worktree 及分支',
      archivedWtToast: '已封存，已清理 Worktree',
      archivedPrunedToast: '已封存，已清理失效 Worktree 記錄',
      archivedKeptDirtyToast: '已封存，保留 Worktree（存在未提交修改）',
      archivedKeptUnmergedToast: '已封存，保留 Worktree（存在未合併提交）',
      archivedWtErrToast: (e) => `已封存，Worktree 未移除（${e}）`,
      archiveErrToast: '封存失敗',
      toastCloseTip: '關閉提示',
      toastExpandTip: '點擊查看完整訊息',
      toastCollapseTip: '收起詳情',
      toastCopyBtn: '複製',
      toastCopiedBtn: '已複製',
      cleanedWtAndBranchToast: '已清理 Worktree 及分支',
      cleanedWtToast: '已清理 Worktree',
      cleanedPrunedToast: '已清理失效 Worktree 記錄',
      keptDirtyToast: '未移除：Worktree 存在未提交修改',
      keptUnmergedToast: '未移除：分支存在未合併提交',
      cleanupErrToast: '清理 Worktree 失敗',
      modalArchiveTitle: '封存工作執行緒',
      modalCleanTitle: '清理 Git Worktree',
      modalArchiveConfirm: '確認封存',
      modalArchiveForceConfirm: '強制封存並刪除',
      modalCleanConfirm: '清理 Worktree',
      modalCleanForceConfirm: '強制移除',
      modalWorking: '處理中…',
      modalRemoveWtOpt: '同時移除 Git Worktree 目錄並清理已合併分支',
      modalDelBranchOpt: '同時刪除關聯的執行緒 Git 分支',
      modalForceWtOpt: '強制刪除未提交或未合併的 Worktree（將捨棄未提交改動與未合併分支）',
      modalStatusClean: '乾淨且已合併',
      modalStatusCherryPicked: '乾淨且已 cherry-pick 合併',
      modalStatusMissing: '目錄已不存在（將自動清理殘留記錄）',
      modalWarnDirtyUnmerged: (dirtyCount, aheadCount) => {
        const parts = [];
        if (dirtyCount > 0) parts.push(`${dirtyCount} 處未提交修改`);
        if (aheadCount > 0) parts.push(`${aheadCount} 個未合併提交`);
        return `偵測到 ${parts.join('與')}。預設會保留此 Worktree 目錄以免遺失改動；如需強制刪除請勾選下方選項。`;
      },
      emptyThreadsTitle: '目前專案暫無活躍執行緒',
      emptyThreadsBody:
        '在中央總控會話直接派發平行任務，或點擊右上角「+ 新增」手動建立。',
      emptyArchived: '尚無已封存執行緒。',
      archivedFilterLabel: '篩選已封存執行緒',
      archivedFilterAll: '全部',
      archivedFilterPendingWt: '待清理 Worktree',
      archivedFilterAllTip: (n) => `顯示全部 ${n} 筆已封存執行緒`,
      archivedFilterPendingTip: (k) =>
        k > 0
          ? `僅顯示仍掛有待清理 Worktree 的 ${k} 筆已封存執行緒`
          : '目前沒有仍掛有待清理 Worktree 的已封存執行緒',
      emptyArchivedPendingWt: '目前暫無待清理的 Worktree。',
      loadingArchived: '正在載入已封存執行緒…',
      loadMoreArchived: (remaining, batch) =>
        `載入更多已封存（再載入 ${batch} 條，剩餘 ${remaining} 條）`,
      loadMoreExternalCodex: (remaining, batch) =>
        `載入更多會話（再載入 ${batch} 條，剩餘 ${remaining} 條）`,
      loadEarlierMessages: (remaining, batch) =>
        `載入更早記錄（再載入 ${batch} 條，剩餘 ${remaining} 條）`,
      emptyWt: '目前尚無獨立 Git Worktree 目錄。',
      fTitle: '執行緒標題',
      fTitlePh: '例如：排查提前建單未觸發自動清關的前置條件',
      fMode: '執行緒模式',
      fModeWorktree: '程式碼編輯',
      fModeReadOnly: '唯讀排查',
      fModeReview: '程式碼審查',
      fModeHintWorktree: (lbl) => `建立獨立 Git Worktree 隔離分支。目前預設模型：${lbl}`,
      fModeHintReadOnly: (lbl) => `快速唯讀排查（無 Git Worktree 開銷）。目前預設模型：${lbl}`,
      fModeHintReview: (lbl) =>
        `程式碼審查模式（無 Worktree，threadType: "review"）。目前 Review 預設模型：${lbl}`,
      fModeHintNoGit: '目前專案未關聯 Git 儲存庫，程式碼編輯（Worktree）模式不可用。',
      fBranch: 'Git 分支名（選填）',
      fModel: '模型',
      fTier: '檔位',
      fWt: '建立獨立 Git Worktree 隔離副本（純唯讀程式碼排查可取消勾選）',
      fWtDisabled: '目前專案未關聯 Git 儲存庫（僅支援無 Worktree 背景會話）',
      fPrompt: '任務說明',
      fPromptPh: '輸入排查目標、錯誤堆疊或修改要求…',
      fSubmit: '啟動執行緒',
      fCreating: '正在啟動…',
      fCancel: '取消',
      fErrReq: '請填寫標題與任務說明',
      libMem: '共享專案記憶 (Project Memory)',
      libSave: '儲存並廣播至 Worktree',
      libSaving: '儲存中…',
      libReload: '重新讀取',
      libSaved: '已儲存並同步至活躍分支',
      libWt: '活躍 Git Worktree 分支',
      wtClean: '乾淨',
      wtCherryPicked: '已 cherry-pick',
      backThreads: '執行緒',
      syncCoord: '同步總控',
      syncTip: '將目前執行緒結論推送至總控會話',
      syncing: '同步中…',
      syncedOk: '✓ 已同步',
      syncNone: '已是最新',
      syncErr: '同步失敗',
      popoutTip: '開啟原生側邊會話分頁',
      sendTip: '傳送追問 (Enter)',
      runningStateTip: '執行緒正在背景執行（輸入內容可繼續追問）',
      stopThreadTip: '停止目前執行中的執行緒',
      stoppingThreadTip: '正在停止執行緒…',
      stopThreadUnsupportedTip: '停止執行緒需要重新載入外掛或視窗（點擊查看說明）',
      stopThreadOk: '已傳送停止指令，執行緒已停止',
      stopThreadAlreadyIdleOk: '執行緒已處於閒置狀態',
      stopThreadErr: '停止執行緒失敗',
      stopThreadUnsupportedErr:
        '目前常駐 Sidecar 後端版本滯後（缺少停止執行緒路由）。請在外掛管理器中關閉再開啟 APT，或重新載入 Antigravity 視窗生效。',
      briefTitle: '初始任務書',
      briefExpand: '展開全部',
      briefCollapse: '收起',
      briefCtx: '查看繼承的專案記憶與分支規則',
      userExpand: (n) => `展開全部 (${n} 行) ▾`,
      userCollapse: '收起長文字 ▴',
      pendingSend: '已投遞至背景執行緒…',
      sending: '正在投遞…',
      waking: '正在喚醒背景執行緒…',
      thinkingOnly: '思考過程',
      thinkingLive: '正在思考…',
      taskResultFallbackTitle: '背景任務已完成',
      traceSummary: (total, parts) => `已執行 ${total} 步（${parts.join(' / ')}）`,
      traceCat: {
        read: '讀取',
        search: '搜尋',
        edit: '修改',
        cmd: '命令',
        mcp: '服務',
        tool: '工具',
      },
      composerPh: '輸入追問或補充指令，輸入 / 喚出指令與 Skill（Enter 傳送）…',
      slashBtnTip: '點擊插入 / 喚出指令與 Skill',
      slashMenuLoading: '正在掃描可用指令與 Skill…',
      slashMenuEmpty: '找不到符合的指令或 Skill',
      slashGroupSkills: '可用 Skills',
      slashGroupHost: '主視窗命令（需在主視窗執行）',
      slashHostBadge: '主視窗',
      slashHostBadgeTip: '此命令需在左側主視窗原生輸入框執行',
      slashSkillChipLabel: '已啟用 Skill',
      slashSkillClearTip: '取消已選 Skill',
      slashHostPopoutToast: (cmd) => `已複製 ${cmd} 並切至主視窗，請在主輸入框貼上發送`,
      slashHostCopiedToast: (cmd) => `已複製 ${cmd}，請在主視窗貼上執行`,
      slashHostBannerTitle: (cmd) => `${cmd} 為主視窗專屬命令`,
      slashHostBannerDesc:
        '內嵌預覽無法直接觸發宿主系統行為。建議複製後切至主視窗主輸入框執行。',
      slashHostBannerSwitchBtn: '複製並切至主視窗',
      slashHostBannerSendPlainBtn: '仍作為純文字傳送',
      slashHostBannerCancelBtn: '取消',
      slashSourceLabels: {
        workspace: '工作區',
        plugin: '外掛',
        global: '全域',
        builtin: '內建',
        host: '主視窗',
      },
      slashSendInvalidActionErr:
        'Sidecar 後端回應缺少傳送確認，請在外掛管理器重新載入 APT 或重新載入視窗。',
      modelSwitchTip: '切換下則訊息使用的模型',
      modelPendingTip: '已選待生效 — 將在下則訊息套用',
      modelPendingPillTag: '下則生效',
      modelPendingBannerFull: (live, next) => `目前 ${live} -> 下則訊息將使用 ${next}`,
      modelPendingBannerCompact: (next) => `下則生效 -> ${next}`,
      modelResetBtn: '還原',
      modelResetAria: (live) => (live ? `還原為目前模型 (${live})` : '還原為目前模型'),
      modelMenuTitle: '模型',
      modelEffortTitle: '思考深度',
      modelBack: '返回',
      modelRunningHint: '執行緒正在執行 — 新模型將在下則訊息生效',
      modelNextMsgHint: '將在下則訊息生效',
      modelMenuCurrentBadge: '目前',
      modelMenuNextBadge: '下則',
      modelLoading: '正在載入模型清單…',
      modelEmpty: '暫無法取得即時模型清單',
      modelDefaultBadge: '預設',
      modelGroupModels: '可用模型',
      roleWorker: '工作執行緒',
      roleReadOnly: '唯讀排查',
      roleReview: '程式碼審查',
      readOnlyMode: '共享會話',
      justNow: '剛剛',
      justNowAgo: '剛剛',
      agoTime: (val, unit) => {
        const u =
          unit === 's' ? ' 秒前' : unit === 'm' ? ' 分鐘前' : unit === 'h' ? ' 小時前' : ' 天前';
        return `${val}${u}`;
      },
      loadingChat: '正在讀取會話記錄…',
      emptyChat: '正在等待執行緒回應…',
      threadLoadErrTitle: '載入會話記錄失敗',
      threadLoadErrFallback: '暫時無法讀取該執行緒訊息，請點擊重試。',
      threadLoadRetryBtn: '重試',
      settingsTip: '設定',
      settingsTitle: '設定',
      settingsTipWithUpdate: (ver) =>
        ver ? `設定 — 有新版本可用 (v${ver})` : '設定 — 有新版本可用',
      settingsTipReloadRequired: '設定 — 外掛已更新，請重新載入生效',
      boardDriftPillLabel: '需重載',
      boardDriftPillTip: '偵測到外掛程式碼已更新，點擊展開重載指引',
      boardDriftDetailsBtn: '查看詳情',
      boardDriftCollapseTip: '收起為頂欄徽章',
      boardDriftBannerTitle: (mismatch, appliedVer) =>
        mismatch?.kind === 'stale_frontend'
          ? '側邊欄頁面版本滯後，請重新載入外掛或視窗'
          : appliedVer
            ? `已更新至 v${appliedVer}，請重新載入外掛以生效`
            : mismatch?.kind === 'stale_backend'
              ? '側邊欄後端版本滯後，請重新載入外掛'
              : mismatch?.reason === 'applied_update'
                ? '已套用外掛更新，請重新載入以生效'
                : '偵測到外掛版本漂移，請重新載入以生效',
      boardDriftBannerDesc: (mismatch) => {
        const parts = [];
        if (
          mismatch?.startedVersion &&
          mismatch?.diskVersion &&
          mismatch.startedVersion !== mismatch.diskVersion
        ) {
          parts.push(`v${mismatch.startedVersion} -> v${mismatch.diskVersion}`);
        }
        const sSha = String(mismatch?.startedGitSha || '').trim();
        const dSha = String(mismatch?.diskGitSha || '').trim();
        if (sSha && dSha) {
          const sa = sSha.toLowerCase();
          const sb = dSha.toLowerCase();
          if (!sa.startsWith(sb) && !sb.startsWith(sa)) {
            parts.push(`${sSha} -> ${dSha}`);
          }
        }
        if (mismatch?.appliedBranchTransition) {
          parts.push(`分支 ${mismatch.appliedBranchTransition}`);
        }
        const files = Array.isArray(mismatch?.changedFiles)
          ? mismatch.changedFiles.filter(Boolean)
          : [];
        if (files.length > 0) {
          const preview =
            files.slice(0, 2).join(', ') +
            (files.length > 2 ? ` (+${files.length - 2})` : '');
          parts.push(preview);
        }
        const guide =
          mismatch?.kind === 'stale_frontend'
            ? '目前側邊欄頁面仍停留在舊版本快照，請在外掛管理器中關閉再開啟 APT，或重新載入 Antigravity 視窗。'
            : '請在外掛管理器中關閉再開啟 APT，或重新載入 Antigravity 視窗。';
        return parts.length > 0 ? `${parts.join('；')} — ${guide}` : guide;
      },
      updateHdr: '版本與更新',
      updateInstallGit: 'Git 安裝',
      updateInstallRelease: '發行版安裝',
      updateChannelLabel: '追蹤渠道',
      updateChannelStable: '穩定版 (stable)',
      updateChannelDev: '先行版 (dev)',
      updateChannelHintStable: '追蹤 origin/main 分支與最新正式版（vX.Y.Z / stable）。',
      updateChannelHintDev: '追蹤 origin/dev 分支，搶先體驗先行版與最新改進。',
      updateCurrentLabel: '目前版本',
      updateTargetLabel: '目標版本',
      updateBranchDetached: '游離 HEAD',
      updateBadgeChecking: '檢查中…',
      updateBadgeAvailable: '有新版本',
      updateBadgeSwitch: '待切換渠道',
      updateBadgeUpToDate: '已是最新',
      updateBadgeDirty: '工作區未提交',
      updateBadgeOffline: '離線',
      updateBadgeUnchecked: '未檢查',
      updateBehindCommits: (n) => `落後 ${n} 個提交`,
      updateAheadCommits: (n) => `領先 ${n} 個提交`,
      updateSwitchBranchHint: (cur, tgt) => `將從 ${cur || '游離 HEAD'} 切換至 ${tgt}`,
      updateCheckedAgo: (ago) => `上次檢查：${ago}`,
      updateNotCheckedYet: '點擊「檢查更新」偵測最新版本。',
      updateCheckBtn: '檢查更新',
      updateCheckingBtn: '檢查中…',
      updateApplyBtn: '一鍵更新',
      updateSwitchApplyBtn: '切換渠道並更新',
      updateApplyingBtn: '更新中…',
      updateReleaseBtn: '前往 GitHub Release ↗',
      updateReleaseNotesTitle: '更新日誌',
      updateReleaseNotesLink: 'GitHub Release ↗',
      updateReleasePreBadge: '先行版',
      updateDirtyWarn: (n) =>
        `偵測到本地外掛目錄存在 ${n} 處未提交修改。為防止覆寫本地改動，已停用一鍵更新（絕不執行 git reset --hard）。請先提交或清理改動後重試。`,
      updateNonGitHint:
        '目前為非 Git 方式安裝，不會修改本地檔案；請前往 GitHub Release 下載最新版本。',
      updateReloadBanner: (ver) =>
        `已更新至 v${ver}，請在外掛管理器中關閉再開啟 APT 或重新載入 Antigravity 視窗生效。`,
      updateModalTitle: '確認更新外掛',
      updateModalConfirm: '確認更新',
      updateModalNote:
        '僅在本地工作區乾淨時安全執行快進拉取（fast-forward），絕不強制重設改動。更新完成後請在外掛管理器中關閉再開啟 APT 或重新載入 Antigravity 視窗生效。',
      updateToastUpToDate: '已是最新版本',
      updateToastReloadRequired: '外掛已更新，請重新載入外掛或視窗生效',
      updateToastAvailable: (ver) => `發現新版本 v${ver}`,
      updateToastApplied: '已更新至新版本，請重新載入外掛或視窗生效',
      updateToastCheckErr: '檢查更新失敗',
      updateToastApplyErr: '外掛更新失敗',
      apiTimeoutErr: (sec) => `請求逾時（超過 ${sec} 秒），請稍後重試。`,
      apiHttpErr: (status) => `側邊欄服務請求失敗（HTTP ${status}）`,
      apiInvalidJsonErr: '側邊欄後端回傳了非 JSON 回應，請稍後重試或重新載入外掛。',
      sidecarMismatchErr:
        '偵測到外掛後端程序版本滯後（缺少新介面路由）。請在外掛管理器中關閉再開啟 APT，或重新載入 Antigravity 視窗生效。',
      updateBadgeReloadRequired: '需重新載入',
      updateChannelMismatchHint:
        '後端程序版本滯後，重新載入外掛或視窗前暫無法確認目前渠道狀態。',
      updateBackendMismatchBanner: (startedVer, diskVer, detail = null) => {
        if (detail?.kind === 'stale_frontend') {
          const sSha = String(detail?.startedGitSha || '').trim();
          const dSha = String(detail?.diskGitSha || '').trim();
          const shaDiff =
            sSha &&
            dSha &&
            !sSha.toLowerCase().startsWith(dSha.toLowerCase()) &&
            !dSha.toLowerCase().startsWith(sSha.toLowerCase())
              ? `${sSha} -> ${dSha}`
              : '';
          if (startedVer && diskVer && startedVer !== diskVer) {
            const shaSuffix = shaDiff ? `（${shaDiff}）` : '';
            return `目前側邊欄頁面（v${startedVer}）落後於已重啟的後端 / 磁碟版本（v${diskVer}）${shaSuffix}。請在外掛管理器中關閉再開啟 APT，或重新載入 Antigravity 視窗生效。`;
          }
          if (shaDiff) {
            return `目前側邊欄頁面（${sSha}）落後於已更新的後端 / 磁碟提交（${dSha}）。請在外掛管理器中關閉再開啟 APT，或重新載入 Antigravity 視窗生效。`;
          }
          if (detail?.reason === 'newer_backend_api') {
            return '偵測到側邊欄後端已重啟至更新的介面版本，目前開啟的頁面仍停留在舊版本。請在外掛管理器中關閉再開啟 APT，或重新載入 Antigravity 視窗生效。';
          }
          return '偵測到目前側邊欄頁面版本滯後於已重啟的後端程序。請在外掛管理器中關閉再開啟 APT，或重新載入 Antigravity 視窗生效。';
        }
        const files = Array.isArray(detail?.changedFiles)
          ? detail.changedFiles.filter(Boolean)
          : [];
        const filesPreview =
          files.length > 0
            ? `（${files.slice(0, 2).join(', ')}${files.length > 2 ? ` +${files.length - 2}` : ''}）`
            : '';
        if (startedVer && diskVer && startedVer !== diskVer) {
          return `目前常駐後端程序（v${startedVer}）落後於磁碟外掛版本（v${diskVer}）${filesPreview}。請在外掛管理器中關閉再開啟 APT，或重新載入 Antigravity 視窗生效。`;
        }
        if (filesPreview) {
          return `偵測到磁碟核心模組已更新${filesPreview}，目前常駐後端仍執行啟動時舊程式碼。請在外掛管理器中關閉再開啟 APT，或重新載入 Antigravity 視窗生效。`;
        }
        return '偵測到常駐 Sidecar 後端程序版本滯後於目前頁面。請在外掛管理器中關閉再開啟 APT，或重新載入 Antigravity 視窗生效。';
      },
      settingsBack: '返回',
      settingsScopeGlobal: '全域預設',
      settingsScopeProject: '目前專案',
      settingsScopeKickerGlobal: '全域預設設定',
      settingsScopeKickerProject: '目前專案覆寫',
      settingsGlobalHint:
        '適用於所有專案（除非個別專案另有覆寫）。總控派發與「新增」執行緒未指定模型時將套用此預設設定。',
      settingsProjectHint: (proj) =>
        `僅對目前專案「${proj}」生效；選擇「跟隨全域預設」即可繼承全域設定。`,
      settingsModelsHdr: '預設工作執行緒模型與執行引擎',
      settingsWorktreeLabel: '程式碼編輯 / Worktree 執行緒預設模型',
      settingsWorktreeDesc: '用於建立獨立 Git Worktree 分支並修改程式碼的任務（createWorktree: true）。',
      settingsReadOnlyLabel: '唯讀排查 / 無 Worktree 執行緒預設模型',
      settingsReadOnlyDesc: '用於快速唯讀排查或非 Git 專案任務（createWorktree: false）。',
      settingsReviewLabel: '程式碼審查 / Review 執行緒預設模型',
      settingsReviewDesc:
        '用於程式碼審查與交叉評審執行緒（threadType: "review"，createWorktree: false）。',
      settingsFollowGlobal: (lbl) => `跟隨全域預設 (${lbl})`,
      settingsSave: '儲存設定',
      settingsSaving: '儲存中…',
      settingsSavedToast: '設定已儲存',
      settingsSaveErr: '儲存設定失敗',
      settingsResetGlobal: '恢復預設',
      settingsResetProject: '清除專案覆寫',
      settingsResetToast: '已恢復預設設定',
      settingsClearedProjectToast: '已清除目前專案覆寫',
      settingsEngineColLabel: '引擎',
      settingsModelColLabel: '模型',
      settingsTierColLabel: '檔位',
      settingsTierDefault: '預設',
      settingsTierStandard: '標準',
      settingsTierNone: '—',
      settingsInheritOption: '跟隨主會話模型 (inherit)',
      settingsInheritDraftOption: '跟隨主會話模型 (尚無回合記錄)',
      settingsInheritWithModel: (lbl) => `跟隨主會話模型 (${lbl})`,
      settingsInheritShort: '跟隨主會話模型',
      settingsInheritActiveNote: (model) =>
        `「跟隨主會話模型」讀取總控最近一次已執行回合的模型（目前：${model}）。在主視窗切換模型後，傳送一則訊息即可同步生效。`,
      settingsInheritDraftNote:
        '「跟隨主會話模型」讀取總控最近一次已執行回合的模型。目前尚無已執行回合記錄（草稿態），在總控會話傳送一則訊息後即可同步；在此之前新增執行緒將安全回退至 Gemini Pro。',
      settingsRefreshModelsTip: '重新整理模型清單與主會話模型',
      useSettingsDefault: (lbl) => `使用設定預設 (${lbl})`,
      usageTokensLabel: 'Tokens',
      usageCompactLine: '壓縮線',
      usageCompacts: (n) => `${n} 次壓縮`,
      usageDetailTip: (inp, out, cache) => `輸入 ${inp} | 輸出 ${out} | 快取 ${cache}`,
      usageDurationLabel: '耗時',
      usageDurationTip: ({ total, turn, turns, created }) =>
        `累計 ${total} | 本輪 ${turn} | 共 ${turns} 輪${created ? ` | 建立於 ${created}` : ''}`,
      decisionsTitle: '待決策',
      decisionBadge: '待決策',
      decisionAutoTag: '自動提示',
      decisionToggleTip: '展開或收起待決策區',
      decisionDismissTip: '忽略此提醒',
      decisionThreadTip: (tid) => `定位至執行緒 ${tid}`,
      decisionWorking: '處理中…',
      decisionSentCoordToast: '已將決策傳送給總控執行',
      decisionDismissedToast: '已忽略該待決策項',
      decisionActionErrToast: '執行決策操作失敗',
      decisionAutoMergeTitle: '分支已就緒，待合併',
      decisionAutoMergeSummary: (title, branch, commits) =>
        `${title}${branch ? `（${branch}，+${commits} 次提交）` : `（+${commits} 次提交）`}`,
      decisionAutoMergeBtn: '合併至目標分支',
      decisionAutoArchiveTitle: (isCherry) =>
        isCherry ? '已 cherry-pick 合併，待驗收封存' : '已合併，待驗收封存',
      decisionAutoArchiveSummary: (title, branch) => `${title}${branch ? `（${branch}）` : ''}`,
      decisionAutoArchiveBtn: '驗收封存',
      decisionDismissBtn: '忽略',
      decisionCustomBtn: '其他指令',
      decisionCustomPlaceholder: '輸入給總控的自訂指令…',
      decisionCustomSendBtn: '傳送',
      decisionCustomEmptyToast: '請先輸入自訂指令內容',
      decisionCustomSentToast: '已將自訂指令傳送給總控',
      decisionCustomInputTip: '按 Enter 傳送，按 Esc 收起',
      decisionCustomUnsupportedErr: '目前側邊欄後台版本過舊，請重新載入後再傳送自訂指令',
      decisionCustomTooLongToast: (max) => `自訂指令長度不能超過 ${max} 個字元`,
      decisionAlreadyResolvedToast: '該待決策項已被處理',
      memThinIndexTitle: '常駐薄索引 (Thin Index)',
      memTopicsTitle: '按需專題知識庫',
      memNewTopicBtn: '+ 新增專題',
      memBackIndexBtn: '← 返回薄索引',
      memDeleteTopicBtn: '刪除',
      memEditTopicBtn: '編輯',
      memTopicIdLabel: '專題 ID (kebab-case)',
      memTopicTitleLabel: '專題名稱',
      memTopicKeywordsLabel: '觸發關鍵字 / 涉及路徑（逗號分隔）',
      memTopicSummaryLabel: '一句話摘要',
      memTopicIdPh: '如 ls-rpc、sidecar-ui',
      memTopicTitlePh: '如 Sidecar 看板與前端約束',
      memTopicKeywordsPh: 'sidecars/threads/, app.js, DOM',
      memTopicSummaryPh: '顯示於薄索引表中的簡明摘要',
      memNewTopicBadge: '新增專題',
      memEditingTopicBadge: (id) => `專題: ${id}`,
      memDirtyTag: '未儲存',
      memSaveTopicBtn: '儲存專題並同步索引',
      memTopicSavedToast: (id) => `已儲存專題 ${id} 並廣播至活躍分支`,
      memTopicDeletedToast: (id) => `已刪除專題 ${id} 並更新薄索引`,
      memTopicEmptyErr: '請輸入合法的小寫 kebab-case 專題 ID（例如 ls-rpc）',
      memTopicExistsErr: (id) => `專題「${id}」已存在，請更換其他 ID 或直接編輯既有專題`,
      memSaveErrToast: '儲存記憶失敗',
      memUnsupportedErr: '目前側邊欄後台版本過舊，請重新載入後再管理專題知識庫',
      memTopicsEmpty: '尚無按需專題檔案。將各模組細節拆分至專題，可維持薄索引精煉並降低執行緒上下文負擔。',
      memSizeTag: (lines, bytes) => {
        const kb = bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`;
        return `${lines}行 / ${kb}`;
      },
      memBudgetWarnText: (lines, maxLines, bytes, maxBytes) => {
        const limLines =
          Number.isFinite(Number(maxLines)) && Number(maxLines) > 0 ? Number(maxLines) : 60;
        const limBytes =
          Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : 4096;
        const limKbNum = limBytes / 1024;
        const limKb = Number.isInteger(limKbNum) ? `${limKbNum} KB` : `${limKbNum.toFixed(1)} KB`;
        const hasBytes =
          bytes !== undefined &&
          bytes !== null &&
          Number.isFinite(Number(bytes)) &&
          Number(bytes) >= 0;
        const sizePart = hasBytes ? ` / ${(Number(bytes) / 1024).toFixed(1)} KB` : '';
        return `目前薄索引已達 ${lines} 行${sizePart}（建議 <= ${limLines} 行且 <= ${limKb}），建議將模組細節拆分至專題知識庫以防止上下文膨脹。`;
      },
      memMigrateTitle: '升級為雙層知識庫（無損）',
      memMigrateDesc: (lines, legacyId) =>
        `目前 project-memory.md 已達 ${lines} 行且尚未拆分專題。可發給總控按模組語意拆分，或先零 Token 純本地備份至「${legacyId}」並重設為空白薄索引範本。`,
      memMigrateSplitBtn: '發給總控智慧拆分',
      memMigrateArchiveBtn: (legacyId) => `純本地歸檔至 ${legacyId}`,
      memModalDelTitle: '刪除知識專題',
      memModalDelWarn: (id) =>
        `將永久刪除 .agents/memory/${id}.md，自動移除薄索引表中對應列，並同步清理活躍 Worktree 副本。`,
      memModalDelConfirm: '確認刪除專題',
      memModalArchiveTitle: '純本地無損歸檔並重設薄索引',
      memModalArchiveWarn: (legacyId) =>
        `純本地零 Token 操作：系統會將目前完整 project-memory.md 原樣無損備份至 .agents/memory/${legacyId}.md（絕不覆寫既有專題），並將 project-memory.md 重設為空白薄索引範本，不會呼叫 AI 按模組拆解專題。如需 AI 按模組語意提煉，請改選「發給總控智慧拆分」，或在歸檔完成後點擊 ${legacyId} 專題卡片上的「智慧拆分」按鈕。`,
      memModalArchiveConfirm: '本地備份並重設範本',
      memModalSplitTitle: '發給總控智慧拆分記憶',
      memModalSplitWarn:
        '將向目前活躍專案總控傳送結構化整理指令，由總控按模組語意將超長 project-memory.md 拆分為專題檔案並精簡薄索引。',
      memModalSplitConfirm: '傳送給總控',
      memLegacySplitBtn: '智慧拆分',
      memLegacySplitBtnTip: (id) =>
        `發給總控將歸檔專題 ${id} 智慧拆分為按需專題並自動清理舊歸檔`,
      memModalLegacySplitTitle: '發給總控智慧拆分歸檔專題',
      memModalLegacySplitWarn: (id) =>
        `將向目前活躍總控傳送結構化整理指令：閱讀 .agents/memory/${id}.md，按業務模組拆分為多個按需專題並精煉常駐薄索引（<= 60 行 / ~4KB），核驗無資訊遺漏後自動刪除舊歸檔 ${id}.md。`,
      memModalLegacySplitConfirm: '發給總控拆分',
      memLegacySplitSentToast: (id) => `已向總控傳送「${id}」智慧拆分指令`,
      memLegacySplitNeedCoordErr: '請先綁定目前專案的活躍總控會話，再執行智慧拆分。',
      memLegacySplitUnsupportedErr: '舊歸檔專題智慧拆分需要重新載入 Sidecar 後台服務後方可使用。',
      memArchiveSuccessToast: (id) => `已純本地歸檔至 ${id} 並重設薄索引範本`,
      memSplitSentToast: '已向總控傳送智慧拆分指令',
      memMigrateErrToast: '記憶升級操作失敗',
      decisionAutoStallTitle: '執行緒疑似停滯，待核查',
      decisionAutoStallSummary: (title, dur) => `${title}（已停滯約 ${dur}）`,
      decisionAutoStallInspectBtn: '喚醒總控核查',
      decisionAutoStallSnoozeBtn: '暫緩',
      wdPatrolBtn: '巡檢',
      wdPatrolStalledBtn: (n) => `疑似停滯 ${n}`,
      wdPatrolOffBtn: '巡檢已關',
      wdPatrolBusy: '巡檢中…',
      wdPatrolClockAgo: (clock, ago) => `${clock}（${ago}）`,
      wdPatrolTip: (enabled, lastPatrol, thrMin, intervalSec = 30) => {
        const sec = Math.max(1, Math.round(Number(intervalSec) || 30));
        return enabled
          ? `看門狗運行中（每 ${sec} 秒巡檢，停滯閾值 ${thrMin} 分鐘，上次巡檢：${lastPatrol}），點擊立即巡檢`
          : `看門狗已關閉（上次巡檢：${lastPatrol}），點擊執行單次手動巡檢`;
      },
      wdPatrolOkToast: (checked, stalled) =>
        stalled > 0
          ? `巡檢完成：發現 ${stalled} 個疑似停滯（共查 ${checked} 個）`
          : `巡檢完成：${checked} 個活躍執行緒狀態正常`,
      wdPatrolSkippedToast: '目前無活躍執行緒，已略過巡檢',
      wdPatrolErrToast: '看門狗巡檢失敗',
      wdStalledBadge: '疑似停滯',
      wdSnoozedBadge: '已暫緩巡檢',
      wdStallDetail: (dur, deferred) =>
        deferred
          ? `已無進展約 ${dur}（總控執行中，告警已排隊）`
          : `已無進展約 ${dur}`,
      wdSnoozeDetail: (rem) => `已暫緩看門狗巡檢（剩餘約 ${rem}）`,
      wdWakeBtn: '立即喚醒檢查',
      wdWakingBtn: '檢查中…',
      wdSnoozeBtn: (min) => `暫緩 ${min}m`,
      wdUnsnoozeBtn: '恢復巡檢',
      wdWakeSentToast: '已喚醒總控核查該執行緒',
      wdWakeDeferredToast: '總控正在執行中，告警已排隊待閒置投遞',
      wdWakeHealthyToast: '該執行緒目前狀態正常，未偵測到停滯',
      wdSnoozedToast: (min) => `已暫緩巡檢 ${min} 分鐘`,
      wdUnsnoozedToast: '已恢復該執行緒看門狗巡檢',
      wdSnoozeErrToast: '更新暫緩狀態失敗',
      wdUnsupportedErr: '目前側邊欄後端版本過舊，請重新載入後再使用看門狗巡檢',
      wdHdr: '背景看門狗巡檢',
      wdBadgeOn: '運行中',
      wdBadgeOff: '已關閉',
      wdBadgeReload: '需重新載入',
      wdEnabledLabel: '自動卡死巡檢',
      wdEnabledFollow: (onOff) => `跟隨全域 (${onOff})`,
      wdEnabledOn: '開啟',
      wdEnabledOff: '關閉',
      wdDescGlobal:
        '在 Sidecar 背景依專案獨立巡檢（零空轉 Token），總控執行中時自動延後投遞不打斷主會話。',
      wdDescProject: (proj) =>
        `僅覆寫專案「${proj}」的看門狗巡檢設定；數值項留空表示繼承全域預設。`,
      wdIntervalLabel: '巡檢間隔 (秒)',
      wdStallLabel: '停滯閾值 (分鐘)',
      wdBgTaskLabel: '背景任務閾值 (分鐘)',
      wdMismatchLabel: '狀態錯配寬限 (分鐘)',
      wdCooldownLabel: '告警冷卻 (分鐘)',
      wdEscalatedLabel: '階梯退避冷卻 (分鐘)',
      wdSaveBtn: '儲存看門狗',
      wdSavingBtn: '儲存中…',
      wdResetGlobalBtn: '恢復預設',
      wdResetProjectBtn: '清除專案覆寫',
      wdPatrolNowBtn: '立即巡檢',
      wdSavedToast: '看門狗設定已儲存',
      wdResetToast: '已恢復看門狗預設設定',
      wdClearedProjToast: '已清除目前專案看門狗覆寫',
      wdSaveErr: '儲存看門狗設定失敗',
      wdMetaParts: (source, lastPatrol, stalledCount, intervalSec = 30) => {
        const sec = Math.max(1, Math.round(Number(intervalSec) || 30));
        const items = [
          { kind: 'source', text: String(source || '') },
          { kind: 'interval', text: `每 ${sec} 秒巡檢` },
          { kind: 'patrol', text: `上次巡檢：${lastPatrol}` },
        ];
        if (stalledCount > 0) items.push({ kind: 'stalled', text: `疑似停滯：${stalledCount}` });
        return items.filter((item) => item.text);
      },
      wdMetaLine: (source, lastPatrol, stalledCount, intervalSec = 30) => {
        const sec = Math.max(1, Math.round(Number(intervalSec) || 30));
        return `${source}，每 ${sec} 秒巡檢，上次巡檢：${lastPatrol}${stalledCount > 0 ? `，疑似停滯：${stalledCount}` : ''}`;
      },
      wdSourceProject: '目前專案覆寫',
      wdSourceGlobal: '全域預設',
      wdNeverPatrolled: '尚未巡檢',
      batchArchiveBtnCount: (k) => `一鍵歸檔 (${k})`,
      batchArchiveBtnEmpty: '一鍵歸檔',
      batchArchiveReadyTip: (k, ids) =>
        `通知總控批次封存 ${k} 個已合併且乾淨的可封存 Worktree${ids ? `（${ids}）` : ''}`,
      batchArchiveEmptyTip: '目前暫無已合併且乾淨的可封存 Worktree',
      batchArchiveNoCoordTip: '請先綁定專案總控會話後再觸發批次封存',
      batchArchiveUnsupportedTip: '側邊欄後端版本過舊，請重新載入外掛或視窗後再使用一鍵歸檔',
      batchArchiveUnsupportedErr:
        '目前常駐 Sidecar 後端版本滯後（缺少批次封存路由）。請在外掛管理器中關閉再開啟 APT，或重新載入 Antigravity 視窗生效。',
      batchArchiveModalTitle: '批次封存可歸檔 Worktree',
      batchArchiveModalHeadline: (k) =>
        `已偵測到 ${k} 個已合併且工作樹乾淨的 Worktree，確認交由總控主會話批次封存清理：`,
      batchArchiveModalSafePill: '僅清理乾淨且已合併',
      batchArchiveModalNotice:
        '安全保障：執行中、有未提交改動或仍有未合併提交的 Worktree 均不受影響；確認後後端將再次即時核驗乾淨與合併狀態，並通知總控主會話逐一安全清理 Worktree 與分支。',
      batchArchiveModalConfirm: (k) => `確認交由總控封存 (${k})`,
      batchArchiveModalWorking: '通知總控中…',
      batchArchiveSentToast: (k) => `已通知總控封存 ${k} 個可歸檔 Worktree`,
      batchArchiveErrToast: '批次封存請求失敗',
      fEngineLabel: '執行引擎',
      fEngineAgy: 'Antigravity',
      fEngineCodex: 'Codex CLI',
      codexBadgeLabel: 'Codex',
      codexRoleLabel: 'Codex CLI',
      codexHdr: 'Codex CLI 外部執行引擎',
      codexBadgeReady: '已就緒',
      codexBadgeUnauth: '需登入',
      codexBadgeMissing: '未安裝',
      codexBadgeReload: '需重載',
      codexCliLabel: '程式',
      codexAuthLabel: '登入狀態',
      codexBinMissing: '未偵測到 Codex CLI',
      codexAuthOk: (mode) => (mode ? `已登入 (${mode})` : '已登入'),
      codexAuthMissing: '尚未登入 — 請先在終端機執行 `codex login`',
      codexPathLabel: '自訂 CLI 路徑覆寫（可選）',
      codexPathPh: '留空則自動偵測 PATH / npm shim / 本機安裝路徑',
      codexPathDesc:
        '留空時依設定路徑、PATH、npm 全域 shim（靜態解析，停用 shell 執行）與桌面版路徑依序搜尋。',
      codexDefaultEnginesLabel: '依執行緒類型設定預設執行引擎',
      codexEngWorktree: '程式碼開發',
      codexEngReadOnly: '唯讀排查',
      codexEngReview: '程式碼審查',
      codexEngFollowGlobal: (eng) => `跟隨全域 (${eng})`,
      codexConfigTomlLabel: '跟隨 Codex config.toml',
      codexDefaultModelAuto: (lbl) => (lbl ? `跟隨 Codex 設定 (${lbl})` : '跟隨 Codex config.toml'),
      codexEffortFollowConfig: '自動（依模型預設）',
      codexCatalogSrcCache: 'models_cache.json',
      codexCatalogSrcBundled: 'CLI 內建目錄',
      codexCatalogSrcConfig: 'config.toml',
      codexModeRowDesc: (effLbl, srcLabel) =>
        `Codex CLI (${effLbl})${srcLabel ? ` | 離線目錄：${srcLabel}` : ''}`,
      codexSandboxGrp: 'Worktree 沙盒策略',
      codexSandboxFollow: (sb) => `跟隨全域 (${sb})`,
      codexSandboxWorkspace: 'workspace-write',
      codexSandboxDanger: 'danger-full-access',
      codexSandboxDesc:
        '程式碼開發執行緒預設使用 workspace-write（全自動免審批）；唯讀排查與審查執行緒固定鎖定為 read-only。',
      codexSaveBtn: '儲存 Codex 設定',
      codexSavingBtn: '儲存中…',
      codexResetGlobalBtn: '恢復預設',
      codexResetProjectBtn: '清除專案覆寫',
      codexInstallBtn: '一鍵安裝',
      codexCopyLoginBtn: '複製 `codex login`',
      codexCopiedCmdToast: '指令已複製到剪貼簿',
      codexSettingsBtn: '前往設定',
      codexDrawerMissingWarn:
        '目前主機尚未安裝 Codex CLI。可點擊「一鍵安裝」自動配置，或於設定頁填入本機可執行路徑。',
      codexDrawerUnauthWarn:
        'Codex CLI 已安裝但尚未登入。派發任務前請先於終端機執行 `codex login`。',
      codexUnsupportedHint:
        '目前 Sidecar 後端版本尚未載入 Codex CLI 引擎能力，請重新載入視窗後再試。',
      codexSavedToast: 'Codex 設定已儲存',
      codexResetToast: '已恢復 Codex 預設設定',
      codexClearedProjToast: '已清除目前專案 Codex 覆寫',
      codexSaveErr: '儲存 Codex 設定失敗',
      codexDangerModalTitle: '確認開啟高權限沙盒 (danger-full-access)？',
      codexDangerModalWarn:
        '風險提示：danger-full-access 會解除工作區寫入隔離，允許 Codex 對本機檔案系統與外部指令進行無沙盒保護的操作。僅在明確需要時啟用，常規任務請使用 workspace-write。',
      codexDangerModalConfirm: '確認開啟高權限',
      codexInstallModalTitle: '一鍵安裝 Codex CLI (@openai/codex)',
      codexInstallModalInfo: (cmd) =>
        `將以固定安全參數執行（停用 shell 拼接）：${cmd}`,
      codexInstallModalConfirm: '立即安裝',
      codexInstallWorking: '正在安裝…',
      codexInstallSuccessToast: 'Codex CLI 安裝成功',
      codexInstallNeedsLoginToast: '安裝成功！請繼續於終端機執行 `codex login` 完成登入',
      codexInstallStalePathWarn: (p) =>
        `全域 Codex CLI 已安裝，但設定的自訂路徑 "${p}" 不存在；請至設定清空覆蓋路徑。`,
      codexInstallNoNpmErr:
        '目前主機未偵測到 npm。請先自官網安裝 Node.js (nodejs.org)，再執行 npm install -g @openai/codex。',
      codexInstallInvalidActionErr:
        '安裝異常：後端未回傳預期的 action="codex_install" 檢核標記。',
      codexCopyBtn: '複製指令',
      codexCopyDoneBtn: '已複製',
      codexRunningPlaceholder: '目前回合執行中，請先停止或等待完成後追問…',
      codexRunningFollowUpWarn: '目前回合執行中，請先停止或等待完成後追問',
      codexSendWorktreeRemovedErr:
        '此執行緒的隔離 Worktree 已清理，禁止直接寫入主倉，請新建 Worktree 執行緒',
      stError: '異常',
      errBadgeLabel: '異常結束',
      subErrorDefault: 'Codex 程序異常結束（開啟預覽查看詳情）',
      traceExitCode: (code) => `結束碼 ${code}`,
      traceMoreFiles: (n) => `另有 ${n} 個檔案`,
      traceDiffLabel: '變更補丁',
      codexResumeBtn: '複製 resume',
      codexResumeBtnTip: (sid) =>
        sid
          ? `複製恢復指令: codex resume ${sid}`
          : '尚無 Codex 會話 ID，重試或首輪啟動後自動產生',
      codexResumeCopiedToast: '已複製 `codex resume` 恢復指令',
      codexResumeMissingToast: '尚無 Codex 會話 ID，請先重試或完成首輪啟動',
      codexSandboxTitle: (mode) => `Codex 沙盒策略: ${mode}`,
      slashCodexEmptyHint: '未匹配到 Codex 可用的專案技能（已過濾宿主專用指令）',
      extCodexSecTitle: '外部原生 Codex 會話',
      extCodexReadOnlyBadge: '唯讀',
      extCodexExternalBadge: '外部 Codex',
      extCodexOriginRepo: '主倉',
      extCodexOriginWorktree: 'Worktree',
      extCodexPreviewBtn: '唯讀預覽',
      extCodexRefreshBtn: '重新整理',
      extCodexRefreshTip: '掃描目前專案的外部 ~/.codex/sessions 會話',
      extCodexToggleTip: '展開或收起外部原生 Codex 會話',
      extCodexLoading: '正在掃描外部 Codex 會話…',
      extCodexEmpty: '目前專案尚無未託管的外部原生 Codex 會話。',
      extCodexLoadErr: '掃描外部 Codex 會話失敗',
      extCodexRetryBtn: '重試',
      extCodexMetaReadOnlyNotice:
        '外部原生 Codex CLI 會話唯讀預覽（不觸發執行、不修改任何狀態）',
      extCodexFooterNotice:
        '唯讀模式 — 如需繼續對話，請複製上方 codex resume 指令於終端機恢復。',
      extCodexTruncatedHint: (shownMb, totalMb) =>
        `僅顯示首尾約 ${shownMb}MB（總大小 ${totalMb}MB）`,
      extCodexRefreshDetailTip: '重新整理此外部會話的唯讀時間線',
      extCodexCopyPathBtn: '目錄',
      extCodexLocalArchiveBadge: '僅本機封存',
      extCodexLocalArchiveBadgeTip:
        '對話內容唯讀；封存僅於 APT 本機可逆收納，不會修改或刪除 ~/.codex/ 原生檔案。',
      extCodexViewActive: '活躍',
      extCodexViewArchived: '已封存',
      extCodexArchivedBadge: '已封存',
      extCodexArchivedLoading: '正在載入已封存的外部 Codex 會話…',
      extCodexArchivedEmpty: '目前專案尚無已封存的外部 Codex 會話。',
      extCodexMissingOnDiskBadge: '原檔缺失',
      extCodexMissingOnDiskTip:
        '磁碟上的原始 rollout JSONL 檔案已移動或刪除，僅保留 APT 本機封存快照（可恢復移除封存標記）。',
      extCodexArchiveBtn: '封存',
      extCodexArchiveBtnTip: '僅於 APT 本機可逆軟封存（不會修改或刪除 ~/.codex/ 原檔案）',
      extCodexBatchArchiveBtn: (n) => `全部封存 (${n})`,
      extCodexBatchArchiveTip: '將目前專案的活躍外部 Codex 會話批次於 APT 本機軟封存',
      extCodexUnarchiveBtn: '恢復',
      extCodexUnarchiveBtnTip: '無損恢復至外部 Codex 活躍清單',
      extCodexBatchUnarchiveBtn: (n) => `全部恢復 (${n})`,
      extCodexBatchUnarchiveTip: '一鍵無損恢復目前專案全部已封存外部 Codex 會話',
      extCodexArchiveModalTitleSingle: '封存外部 Codex 會話',
      extCodexArchiveModalTitleBatch: '批次封存外部 Codex 會話',
      extCodexArchiveModalHeadlineBatch: (n) =>
        `確認於本機封存目前專案的 ${n} 個活躍外部 Codex 會話？`,
      extCodexLocalArchivePill: '僅 APT 本機可逆軟封存',
      extCodexArchiveModalNotice:
        '此操作僅於 APT 自有本機狀態中記錄可逆封存標記，隨時可於已封存檢視中無損恢復，絕不會修改、移動或刪除 ~/.codex/ 下的原生檔案或資料庫。',
      extCodexArchiveModalConfirmSingle: '確認本機封存',
      extCodexArchiveModalConfirmBatch: (n) => `確認全部封存 (${n})`,
      extCodexArchiveModalOverflow: (n) => `另有 ${n} 個外部 Codex 會話`,
      extCodexArchiveSuccessSingleToast: '已於 APT 本機封存（未變動 ~/.codex/ 原檔案）',
      extCodexArchiveSuccessBatchToast: (n) => `已於 APT 本機批次封存 ${n} 個外部 Codex 會話`,
      extCodexUnarchiveSuccessSingleToast: '已無損恢復至外部 Codex 活躍清單',
      extCodexUnarchiveSuccessBatchToast: (n) => `已無損恢復 ${n} 個外部 Codex 會話`,
      extCodexArchiveErrToast: '封存外部 Codex 會話失敗',
      extCodexUnarchiveErrToast: '恢復外部 Codex 會話失敗',
      extCodexArchiveUnsupportedErr: '外部 Codex 封存需要重新載入側邊欄後端外掛（API rev 19）。',
      extCodexMetaLocalArchiveNotice:
        '外部原生 Codex CLI 會話唯讀預覽（本機封存不修改 ~/.codex/ 原檔案）',
      boardConflictPillLabel: '雙裝衝突',
      boardConflictPillTip: '偵測到重複安裝的 APT / project-threads 外掛副本，點擊展開說明',
      boardConflictInspectBtn: '查看詳情',
      boardConflictCollapseTip: '收起為頂欄徽章',
      boardConflictBannerTitle: (guard) =>
        guard?.severity === 'warning'
          ? '偵測到 ~/.gemini/config/plugins 下存在重複外掛目錄'
          : '偵測到雙裝外掛衝突（apt 與 project-threads 並存）',
      boardConflictBannerDesc: (guard) => {
        const count = Array.isArray(guard?.conflicts) ? guard.conflicts.length : 0;
        const firstPath = guard?.conflicts?.[0]?.dirPath || '';
        return firstPath
          ? `發現 ${count} 個多餘副本（${firstPath}）。請前往設定檢視路徑並複製手動解除安裝指令。`
          : '偵測到多份 APT / project-threads 外掛目錄，請前往設定檢視並手動清理多餘副本。';
      },
      installGuardCardTitle: (guard) =>
        guard?.status === 'legacy_dir_inplace'
          ? '原地升級目錄提示（plugins/project-threads）'
          : '外掛雙裝衝突檢查',
      installGuardBadgeCritical: '存在衝突',
      installGuardBadgeWarning: '多餘目錄',
      installGuardBadgeInfo: '目錄提示',
      installGuardDualDesc:
        '偵測到 config/plugins 下並存多份 APT / project-threads 副本。為避免 MCP 與 Hook 重複觸發，請確認無需保留後手動刪除多餘目錄並重新載入 Antigravity 視窗。',
      installGuardInplaceDesc:
        '目前透過原地升級於 config/plugins/project-threads 目錄正常執行 APT v2.0；功能不受影響，方便時可手動重裝或規範為 config/plugins/apt 目錄。',
      installGuardTagCurrent: '目前執行',
      installGuardTagEnabled: '已啟用',
      installGuardTagDisabled: '已停用',
      installGuardTagUnknown: '預設啟用',
      installGuardCopyCmdBtn: '複製清理指令',
      installGuardCopiedToast: '已複製清理指令，請在終端機手動執行並重新載入 Antigravity 視窗',
      migrationNoticeTitle: '已從 Project Threads v1.x 無損遷移至 APT v2.0',
      migrationNoticeDesc:
        '執行狀態已原子遷移至 APT。目前總控會話綁定的舊 MCP 名稱 project-threads_coordinator 已更名為 apt_coordinator，可切換新總控或永久關閉此提示。',
      migrationSwitchBtn: '切換總控',
      migrationDismissBtn: '永久關閉',
      migrationDismissErr: '關閉遷移提示失敗',
      migrationDismissUnsupportedErr:
        '目前 Sidecar 後端版本滯後（缺少遷移提示關閉路由）。請在外掛管理器中關閉再開啟 APT，或重新載入 Antigravity 視窗生效。',
      boardInitErrTitle: '暫未取得專案看板狀態',
      boardInitErrDesc: '側邊欄狀態同步逾時或暫時無法使用，背景服務可能仍在恢復連線。',
      boardInitErrReasonLabel: (msg) => `原因：${msg}`,
      boardInitErrFallback: '側邊欄連線逾時或回傳異常',
      boardInitRetryBtn: '立即重試',
      boardInitRetryingBtn: '重試中…',
    },
  };

  let curLocale = 'en';
  const L = () => I18N[curLocale] || I18N.en;

  // ---------- Crisp Monochrome & Swarm Status SVG Icons ----------
  const ICONS = {
    chevronUp: '<svg class="ico ico-sm" viewBox="0 0 24 24"><polyline points="18 15 12 9 6 15"/></svg>',
    chevronDown: '<svg class="ico ico-sm" viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9"/></svg>',
    chevronRight: '<svg class="ico ico-sm" viewBox="0 0 24 24"><polyline points="9 18 15 12 9 6"/></svg>',
    chevronLeft: '<svg class="ico ico-sm" viewBox="0 0 24 24"><polyline points="15 18 9 12 15 6"/></svg>',
    check: '<svg class="ico ico-sm" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>',
    plus: '<svg class="ico ico-sm" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
    arrowUp:
      '<svg class="ico" viewBox="0 0 24 24"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>',
    copy: '<svg class="ico ico-xs" viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    rowSpinner:
      '<svg class="row-spinner" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-opacity=".22" stroke-width="2" fill="none"/><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="2" stroke-dasharray="12 38" stroke-linecap="round" fill="none"/></svg>',
    doneCheck:
      '<span class="done-check-ico" aria-hidden="true"><svg viewBox="0 0 16 16"><polyline points="3.5 8.5 6.5 11.5 12.5 4.5"/></svg></span>',
    waitAlert: '<span class="wait-ico" aria-hidden="true">!</span>',
    archCheck:
      '<span class="arch-ico" aria-hidden="true"><svg viewBox="0 0 16 16"><polyline points="3.5 8.5 6.5 11.5 12.5 4.5"/></svg></span>',
    branch: '<svg class="ico ico-xs" viewBox="0 0 24 24"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>',
    folder: '<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
    popout:
      '<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
    eye: '<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>',
    refresh:
      '<svg class="ico ico-xs" viewBox="0 0 24 24"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
    close: '<svg class="ico ico-xs" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  };

  // ---------- Application State ----------
  let workspace = '';
  let lastHostConvId = '';
  let manualPopoutConvId = '';
  let hostProjectId = '';
  let activeScopeKey = null;
  let scopeEpoch = 0;
  let lastSnapScopeEpoch = -1;
  let lastHasGitRepo = null;
  let isLiveOk = true;
  let currentTab = 'threads';
  let sortMode = 'priority'; // 'priority' | 'recent'
  let archivedFilterMode = 'all'; // 'all' | 'pending_worktree'
  const THREADS_SECTION_COLLAPSED_STORAGE_KEY = 'apt.threadsSectionCollapsed';
  function getSafeLocalStorage() {
    try {
      const s =
        typeof localStorage !== 'undefined'
          ? localStorage
          : typeof window !== 'undefined' && window && window.localStorage
            ? window.localStorage
            : null;
      return s && typeof s.getItem === 'function' && typeof s.setItem === 'function' ? s : null;
    } catch {
      return null;
    }
  }
  function readThreadsSectionCollapsedPref() {
    try {
      const storage = getSafeLocalStorage();
      if (!storage) return false;
      const raw = storage.getItem(THREADS_SECTION_COLLAPSED_STORAGE_KEY);
      return raw === '1' || raw === 'true';
    } catch {
      return false;
    }
  }
  function writeThreadsSectionCollapsedPref(collapsed) {
    try {
      const storage = getSafeLocalStorage();
      if (!storage) return false;
      storage.setItem(THREADS_SECTION_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
      return true;
    } catch {
      return false;
    }
  }
  let tasksCardCollapsed = true; // Compact 1-line summary bar by default (like Swarm o2-prog)
  let threadsSectionCollapsed = readThreadsSectionCollapsedPref();
  let decisionsPanelCollapsed = false;
  const pendingDecisionIds = new Set();
  const expandedCustomDecisionIds = new Set();
  const decisionCustomDrafts = new Map(); // decisionId -> unsent custom instruction draft
  const decisionImeComposingIds = new Set(); // decisionId -> active IME composition
  let lastDecisionsRenderKey = '';
  let deferredDecisionsList = null;
  const threadOpenState = new Map(); // threadId -> boolean
  let lastBoardKey = '';
  let lastBoardHeaderKey = '';
  let lastOverviewTopRenderKey = '';
  let lastThreadsCardsRenderKey = '';
  let threadsCardsDirty = false;
  let threadsCardsRenderedExpanded = false;
  let lastSnap = null;
  let cachedThreads = [];
  let cachedArchivedThreads = [];
  let cachedArchivedScopeKey = '';
  let cachedArchivedDigest = '';
  let cachedArchivedLoaded = false;
  let archivedLoadInFlight = false;
  let archivedVisibleLimit = ARCHIVED_PAGE_SIZE;
  let lastArchivedRenderKey = '';
  let lastLibWtRenderKey = '';
  let cachedDecisions = [];
  let boardScrollTop = 0;
  let boardRefreshInFlight = false;
  let boardRefreshQueuedForce = false;
  let lastBoardRefreshAt = 0;
  let boardInitErrorActive = false;
  let boardInitErrorMessage = '';
  let lastRelTimeRefreshAt = 0;
  let liveDurationTimer = null;
  let dispatchModelSelectDirty = true;
  let lastDispatchModelSelectKey = '';

  let openThreadId = '';
  let openThreadObj = null;
  let lastThreadStamp = '';
  let lastRenderedItems = null;
  let threadRefreshInFlight = false;
  let openThreadReqSeq = 0;
  let openThreadAbortController = null;
  let openThreadEpochRetryCount = 0;
  const openTraceIds = new Set();
  const closedLiveTraceIds = new Set();
  const openSubDetailIds = new Set();
  const expandedUserMsgIds = new Set();
  let threadVisibleCount = THREAD_HISTORY_PAGE_SIZE;
  let briefExpanded = false;
  let isImeComposing = false;
  const boardToastState = {
    text: '',
    tone: 'ok',
    timer: null,
    expiresAt: 0,
    remainingMs: 0,
    hoverPaused: false,
    detailOpen: false,
  };
  const threadToastState = {
    text: '',
    tone: 'ok',
    timer: null,
    expiresAt: 0,
    remainingMs: 0,
    hoverPaused: false,
    detailOpen: false,
  };
  const settingsToastState = {
    text: '',
    tone: 'ok',
    timer: null,
    expiresAt: 0,
  };
  let toastCopyResetTimer = null;
  let threadToastCopyResetTimer = null;
  const cancelingThreadIds = new Set();
  let sendFollowUpInFlight = false;
  let activeModalCtx = null;
  let selectableModels = [];
  let selectableModelsLoadedAt = 0;
  let selectableModelsLoading = false;
  let selectableModelsPromise = null;
  let modelMenuOpen = false;
  let modelMenuFamilyKey = '';
  const pendingModelByThread = new Map(); // threadId -> selected model object
  let slashCatalogState = {
    key: '',
    loading: false,
    loadedAt: 0,
    skills: [],
    hostCommands: [],
    error: '',
  };
  let slashCatalogPromise = null;
  let slashMenuOpen = false;
  let slashMenuQuery = '';
  let slashMenuReplaceRange = null;
  let slashMenuActiveIndex = 0;
  let slashMenuFilteredItems = [];
  let activeSlashSkill = null;
  let pendingHostCmdPrompt = null;
  let settingsScreenOpen = false;
  let settingsScope = 'global'; // 'global' | 'project'
  let loadedSettingsData = null; // { settings, effective, scopeKey, coordinatorModelDisplayName, coordinatorModel }
  let settingsSaving = false;
  let settingsRefreshing = false;
  let settingsDirtyByUser = false;
  let settingsLoadInFlight = null;
  let lastSettingsAutoLoadAt = 0;
  let settingsNeedsRefresh = false;
  let lastCoordinatorTurnStamp = '';
  let sidecarFetchSupportsSignal = null;
  let settingsWorktreeGroups = [];
  let settingsReadOnlyGroups = [];
  let settingsReviewGroups = [];
  let dispatchModelGroups = [];
  let dispatchThreadMode = 'worktree'; // 'worktree' | 'readonly' | 'review'
  let pluginUpdateState = null;
  let pluginUpdateChecking = false;
  let pluginUpdateApplying = false;
  let pluginUpdateAppliedVersion = '';
  let pluginUpdatePollTimer = null;
  let backendVersionMismatch = null;
  let serverCapabilities = new Set();
  let updateCardError = '';
  let updateStatusTimer = null;
  let updateStatusNotice = { text: '', tone: 'ok' };
  let memoryActiveView = 'index'; // 'index' | 'topic' | 'new_topic'
  let memoryActiveTopicId = '';
  let memoryEditorDirty = false;
  let memoryImeComposing = false;
  let memorySnapshot = null;
  let memoryActiveTopicData = null;
  let lastMemoryTopicsKey = '';
  let wdPatrolling = false;
  let wdSaving = false;
  let wdDirtyByUser = false;
  let wdDraftEnabled = 'true'; // 'inherit' | 'true' | 'false'
  let wdToastTimer = null;
  const wdBusyThreadIds = new Set();
  let dispatchEngineOverride = ''; // '' (follow mode default) | 'antigravity' | 'codex'
  let lastCodexProbe = null;
  let codexProbeLoadedAt = 0;
  let codexProbeReqSeq = 0;
  let codexProbeLoading = false;
  let codexProbeInFlight = null;
  let codexSaving = false;
  let codexInstallInFlight = false;
  let codexDirtyByUser = false;
  let codexDraftSandbox = 'workspace-write'; // 'follow' | 'workspace-write' | 'danger-full-access'
  let codexToastTimer = null;
  let externalCodexExpanded = false;
  let externalCodexLoading = false;
  let externalCodexLoaded = false;
  let externalCodexError = '';
  let externalCodexSessions = [];
  let externalCodexScopeKey = '';
  let externalCodexReqSeq = 0;
  let externalCodexAbortController = null;
  let externalCodexVisibleLimit = EXTERNAL_CODEX_PAGE_SIZE;
  let externalCodexRefreshLastAt = 0;
  let externalCodexInFlightPromise = null;
  let externalCodexInFlightForce = false;
  let externalCodexInFlightIncludeArchived = false;
  let externalCodexInFlightScopeKey = '';
  let externalCodexInFlightEpoch = -1;
  let externalCodexView = 'active'; // 'active' | 'archived'
  let externalCodexArchivedSessions = [];
  let externalCodexArchivedLoaded = false;
  let externalCodexArchivedLoading = false;
  let externalCodexArchivedError = '';
  let externalCodexActiveCount = 0;
  let externalCodexArchivedCount = 0;
  let externalCodexArchivedVisibleLimit = EXTERNAL_CODEX_PAGE_SIZE;
  let externalCodexArchiveMutationInFlight = false;
  let externalCodexMutationToken = 0;
  const externalCodexBusySessionIds = new Set();
  let lastExternalCodexRenderKey = '';
  let lastExternalCodexHeaderKey = '';
  let lastExternalCodexListKey = '';
  let openExternalCodexSessionId = '';
  let openExternalCodexSessionObj = null;
  let openExternalCodexStamp = '';
  let openExternalCodexReqSeq = 0;
  let openExternalCodexAbortController = null;

  // ---------- DOM References ----------
  const elBoardScreen = document.getElementById('board-screen');
  const elThreadScreen = document.getElementById('thread-screen');
  const elSettingsScreen = document.getElementById('settings-screen');
  const elBtnSettings = document.getElementById('btn-settings');
  const elSettingsUpdateDot = document.getElementById('settings-update-dot');
  const elBoardDriftPill = document.getElementById('btn-board-drift-pill');
  const elLblBoardDriftPill = document.getElementById('lbl-board-drift-pill');
  const elBoardDriftBanner = document.getElementById('board-drift-banner');
  const elBoardDriftTitle = document.getElementById('board-drift-title');
  const elBoardDriftDesc = document.getElementById('board-drift-desc');
  const elBtnBoardDriftDetails = document.getElementById('btn-board-drift-details');
  const elBtnBoardDriftCollapse = document.getElementById('btn-board-drift-collapse');
  const elBtnSettingsBack = document.getElementById('btn-settings-back');
  const elSettingsScopeToggle = document.getElementById('settings-scope-toggle');
  const elBtnScopeGlobal = document.getElementById('btn-scope-global');
  const elBtnScopeProject = document.getElementById('btn-scope-project');
  const elSetWorktreeEngine = document.getElementById('set-worktree-engine');
  const elSetWorktree = document.getElementById('set-worktree-model');
  const elSetWorktreeTier = document.getElementById('set-worktree-tier');
  const elSetReadOnlyEngine = document.getElementById('set-readonly-engine');
  const elSetReadOnly = document.getElementById('set-readonly-model');
  const elSetReadOnlyTier = document.getElementById('set-readonly-tier');
  const elSetReviewEngine = document.getElementById('set-review-engine');
  const elSetReview = document.getElementById('set-review-model');
  const elSetReviewTier = document.getElementById('set-review-tier');
  const elFModel = document.getElementById('f-model');
  const elFTier = document.getElementById('f-tier');
  const elFBranchField = document.getElementById('f-branch-field');
  const elFModeSeg = document.getElementById('f-mode-seg');
  const elBtnModeWorktree = document.getElementById('btn-mode-worktree');
  const elBtnModeReadOnly = document.getElementById('btn-mode-readonly');
  const elBtnModeReview = document.getElementById('btn-mode-review');
  const elLblFModeHint = document.getElementById('lbl-f-mode-hint');
  const elFEngineSeg = document.getElementById('f-engine-seg');
  const elBtnEngineAgy = document.getElementById('btn-engine-agy');
  const elBtnEngineCodex = document.getElementById('btn-engine-codex');
  const elFCodexBanner = document.getElementById('f-codex-banner');
  const elFCodexBannerText = document.getElementById('f-codex-banner-text');
  const elBtnFCodexInstall = document.getElementById('btn-f-codex-install');
  const elBtnFCodexCopyLogin = document.getElementById('btn-f-codex-copy-login');
  const elBtnFCodexSettings = document.getElementById('btn-f-codex-settings');
  const elModalCodexCopyRow = document.getElementById('pt-modal-codex-copy-row');
  const elModalCodexCmd = document.getElementById('pt-modal-codex-cmd');
  const elBtnModalCodexCopy = document.getElementById('btn-pt-modal-codex-copy');
  const elBtnSettingsSave = document.getElementById('btn-settings-save');
  const elBtnSettingsReset = document.getElementById('btn-settings-reset');
  const elBtnSettingsRefreshModels = document.getElementById('btn-settings-refresh-models');
  const elSettingsToast = document.getElementById('settings-toast');
  const elSettingsErr = document.getElementById('settings-err');
  const elSettingsInheritNote = document.getElementById('settings-inherit-note');
  const elUpdateCard = document.getElementById('settings-update-card');
  const elUpdateBadge = document.getElementById('update-status-badge');
  const elBtnChannelStable = document.getElementById('btn-channel-stable');
  const elBtnChannelDev = document.getElementById('btn-channel-dev');
  const elBtnUpdateCheck = document.getElementById('btn-update-check');
  const elBtnUpdateApply = document.getElementById('btn-update-apply');
  const elBtnUpdateRelease = document.getElementById('btn-update-release');
  const elUpdateDirtyWarn = document.getElementById('update-dirty-warn');
  const elUpdateNonGitHint = document.getElementById('update-nongit-hint');
  const elUpdateReloadBanner = document.getElementById('update-reload-banner');
  const elUpdateErr = document.getElementById('update-err');
  const elUpdateStatusMsg = document.getElementById('update-status-msg');
  const elBoardBody = document.getElementById('board-body');
  const elLivePill = document.getElementById('live-pill');
  const elLiveLabel = document.getElementById('live-label');
  const elDrawer = document.getElementById('dispatch-drawer');
  const elNewBtn = document.getElementById('btn-new');
  const elToast = document.getElementById('toast');
  const elToastDetail = document.getElementById('toast-detail');
  const elToastDetailMsg = document.getElementById('toast-detail-msg');
  const elToastDetailCopy = document.getElementById('toast-detail-copy');
  const elToastDetailClose = document.getElementById('toast-detail-close');
  const elThreadToastBar = document.getElementById('thread-toast-bar');
  const elThreadToast = document.getElementById('thread-toast');
  const elThreadToastDetail = document.getElementById('thread-toast-detail');
  const elThreadToastDetailMsg = document.getElementById('thread-toast-detail-msg');
  const elThreadToastDetailCopy = document.getElementById('thread-toast-detail-copy');
  const elThreadToastDetailClose = document.getElementById('thread-toast-detail-close');
  const elGoalCard = document.getElementById('goal-card');
  const elDecisionsPanel = document.getElementById('decisions-panel');
  const elBtnOpenCoord = document.getElementById('btn-open-coord');
  const elBtnCardCoord = document.getElementById('btn-card-coord');
  const elBtnRebindCoord = document.getElementById('btn-rebind-coord');
  const elBtnWatchdogPatrol = document.getElementById('btn-watchdog-patrol');
  const elLblWdPatrol = document.getElementById('lbl-wd-patrol');
  const elWdCard = document.getElementById('settings-watchdog-card');
  const elWdStatusBadge = document.getElementById('wd-status-badge');
  const elBtnWdEnabledInherit = document.getElementById('btn-wd-enabled-inherit');
  const elBtnWdEnabledOn = document.getElementById('btn-wd-enabled-on');
  const elBtnWdEnabledOff = document.getElementById('btn-wd-enabled-off');
  const elSetWdInterval = document.getElementById('set-wd-interval');
  const elSetWdStall = document.getElementById('set-wd-stall');
  const elSetWdBgTask = document.getElementById('set-wd-bgtask');
  const elSetWdMismatch = document.getElementById('set-wd-mismatch');
  const elSetWdCooldown = document.getElementById('set-wd-cooldown');
  const elSetWdEscalated = document.getElementById('set-wd-escalated');
  const elWdSettingsMeta = document.getElementById('wd-settings-meta');
  const elWdUnsupportedHint = document.getElementById('wd-unsupported-hint');
  const elBtnWdSave = document.getElementById('btn-wd-save');
  const elBtnWdReset = document.getElementById('btn-wd-reset');
  const elBtnWdPatrolNow = document.getElementById('btn-wd-patrol-now');
  const elWdSettingsToast = document.getElementById('wd-settings-toast');
  const elWdSettingsErr = document.getElementById('wd-settings-err');
  const elBtnChatCoord = document.getElementById('btn-chat-coord');
  const elChatStream = document.getElementById('chat-stream');
  const elChatInput = document.getElementById('chat-input');
  const elSendBtn = document.getElementById('btn-send');
  const elLiveBar = document.getElementById('live-bar');
  const elModelMenu = document.getElementById('pt-model-menu');
  const elSlashMenu = document.getElementById('pt-slash-menu');
  const elComposerSkillBar = document.getElementById('composer-skill-bar');
  const elComposerHostCmdBanner = document.getElementById('composer-host-cmd-banner');
  const elModalBackdrop = document.getElementById('pt-modal-backdrop');
  const elModalTitle = document.getElementById('pt-modal-title');
  const elModalClose = document.getElementById('pt-modal-close');
  const elModalThread = document.getElementById('pt-modal-thread');
  const elModalWtInfo = document.getElementById('pt-modal-wt-info');
  const elModalRebindBox = document.getElementById('pt-modal-rebind-box');
  const elModalBatchList = document.getElementById('pt-modal-batch-list');
  const elLblRebindOld = document.getElementById('lbl-rebind-old');
  const elValRebindOld = document.getElementById('val-rebind-old');
  const elLblRebindNew = document.getElementById('lbl-rebind-new');
  const elValRebindNew = document.getElementById('val-rebind-new');
  const elRebindHint = document.getElementById('pt-rebind-hint');
  const elRebindCreateBox = document.getElementById('pt-rebind-create-box');
  const elLblRebindCreateTitle = document.getElementById('lbl-rebind-create-title');
  const elLblRebindCreateDesc = document.getElementById('lbl-rebind-create-desc');
  const elBtnRebindCreate = document.getElementById('btn-pt-modal-rebind-create');
  const elRebindSelectWrap = document.getElementById('pt-rebind-select-wrap');
  const elLblRebindSelect = document.getElementById('lbl-rebind-select');
  const elModalRebindSelect = document.getElementById('pt-modal-rebind-select');
  const elRebindEmptyCandidates = document.getElementById('pt-rebind-empty-candidates');
  const elLblRebindInput = document.getElementById('lbl-rebind-input');
  const elModalRebindInput = document.getElementById('pt-modal-rebind-input');
  const elModalWarn = document.getElementById('pt-modal-warn');
  const elModalRemoveRow = document.getElementById('pt-modal-remove-row');
  const elModalRemoveWt = document.getElementById('pt-modal-remove-wt');
  const elLblModalRemoveWt = document.getElementById('lbl-modal-remove-wt');
  const elModalBranchRow = document.getElementById('pt-modal-branch-row');
  const elModalDelBranch = document.getElementById('pt-modal-del-branch');
  const elLblModalDelBranch = document.getElementById('lbl-modal-del-branch');
  const elModalForceRow = document.getElementById('pt-modal-force-row');
  const elModalForceWt = document.getElementById('pt-modal-force-wt');
  const elLblModalForceWt = document.getElementById('lbl-modal-force-wt');
  const elModalErr = document.getElementById('pt-modal-err');
  const elModalCancel = document.getElementById('pt-modal-cancel');
  const elModalConfirm = document.getElementById('pt-modal-confirm');
  const elMemMigrateBanner = document.getElementById('mem-migrate-banner');
  const elLblMemMigrateTitle = document.getElementById('lbl-mem-migrate-title');
  const elMemMigrateBadge = document.getElementById('mem-migrate-badge');
  const elLblMemMigrateDesc = document.getElementById('lbl-mem-migrate-desc');
  const elBtnMemSplitCoord = document.getElementById('btn-mem-split-coord');
  const elBtnMemArchiveLegacy = document.getElementById('btn-mem-archive-legacy');
  const elMemBudgetBadge = document.getElementById('mem-budget-badge');
  const elMemViewBar = document.getElementById('mem-view-bar');
  const elBtnMemBackIndex = document.getElementById('btn-mem-back-index');
  const elMemViewBadge = document.getElementById('mem-view-badge');
  const elBtnMemDelTopic = document.getElementById('btn-mem-del-topic');
  const elMemTopicMetaFields = document.getElementById('mem-topic-meta-fields');
  const elMemTopicId = document.getElementById('mem-topic-id');
  const elMemTopicTitle = document.getElementById('mem-topic-title');
  const elMemTopicKeywords = document.getElementById('mem-topic-keywords');
  const elMemTopicSummary = document.getElementById('mem-topic-summary');
  const elMemEditor = document.getElementById('mem-editor');
  const elMemBudgetWarn = document.getElementById('mem-budget-warn');
  const elMemErr = document.getElementById('mem-err');
  const elMemDirtyPill = document.getElementById('mem-dirty-pill');
  const elMemTopicsSection = document.getElementById('mem-topics-section');
  const elMemTopicsCount = document.getElementById('mem-topics-count');
  const elBtnMemNewTopic = document.getElementById('btn-mem-new-topic');
  const elMemTopicsList = document.getElementById('mem-topics-list');
  const elExternalCodexSection = document.getElementById('external-codex-section');
  const elExtSessionMetaBar = document.getElementById('ext-session-meta-bar');
  const elComposerWrap =
    (typeof document.querySelector === 'function' && document.querySelector('.composer-wrap')) ||
    document.getElementById('composer-wrap');
  const elExtReadonlyFooter = document.getElementById('ext-readonly-footer');
  const elBtnExtArchiveCur = document.getElementById('btn-ext-archive-cur');
  const elBtnExtDetailRefresh = document.getElementById('btn-ext-detail-refresh');

  const esc = (s) =>
    String(s || '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]),
    );

  const lowerFirst = (s) => {
    const str = String(s || '');
    if (!str) return '';
    return /^[A-Z][a-z]/.test(str) ? str[0].toLowerCase() + str.slice(1) : str;
  };

  const isPanelHidden = () =>
    document.hidden || window.innerWidth === 0 || window.innerHeight === 0;

  async function syncHostConversationScope() {
    const startEpoch = scopeEpoch;
    const convId = getHostConvId();
    const boundCoordId = String(lastSnap?.coordinator?.conversationId || '').trim();
    if (convId && boundCoordId && convId === boundCoordId && manualPopoutConvId) {
      manualPopoutConvId = '';
      lastBoardKey = '';
    }
    if (convId === lastHostConvId) {
      return false;
    }
    lastHostConvId = convId;
    manualPopoutConvId = '';
    hostProjectId = '';
    lastBoardKey = '';
    if (!String(workspace || '').trim()) {
      lastSnapScopeEpoch = -1;
    }
    if (convId && window.sidecar?.agent?.getConversationMetadata) {
      let metaTimer = null;
      try {
        const meta = await Promise.race([
          Promise.resolve(window.sidecar.agent.getConversationMetadata(convId)),
          new Promise((_, reject) => {
            metaTimer = setTimeout(() => reject(new Error('host_meta_timeout')), HOST_META_TIMEOUT_MS);
          }),
        ]);
        const nestedMeta =
          meta?.response?.conversationMetadata?.metadata ||
          meta?.response?.conversation_metadata?.metadata ||
          meta?.conversation?.metadata ||
          meta?.metadata ||
          meta;
        const rawPid = nestedMeta?.projectId || nestedMeta?.project_id || '';
        if (getHostConvId() === convId && scopeEpoch === startEpoch) {
          hostProjectId =
            rawPid && rawPid !== 'outside-of-project' ? String(rawPid).trim() : '';
        }
      } catch {
        // Backend also resolves authoritative projectId via LS GetConversation
      } finally {
        if (metaTimer) clearTimeout(metaTimer);
      }
    }
    return true;
  }

  function getEffectiveScopeProjectId() {
    const hasWs = Boolean(String(workspace || '').trim());
    if (hasWs) {
      if (lastSnap && lastSnapScopeEpoch === scopeEpoch && lastSnap.scopeKey) {
        const boardPid = String(
          lastSnap.coordinator?.projectId || lastSnap.projectId || '',
        ).trim();
        if (boardPid && boardPid !== 'outside-of-project') {
          return boardPid;
        }
      }
      return '';
    }
    return hostProjectId && hostProjectId !== 'outside-of-project' ? hostProjectId : '';
  }

  function buildScopePayload(extra = {}, { stripUnmatchedHostConv = false } = {}) {
    const hasWs = Boolean(String(workspace || '').trim());
    const hostConvId = typeof getHostConvId === 'function' ? getHostConvId() : '';
    const boardSnapValid = Boolean(
      lastSnap && lastSnapScopeEpoch === scopeEpoch && lastSnap.scopeKey,
    );
    const boardProjectId = boardSnapValid
      ? String(lastSnap.coordinator?.projectId || lastSnap.projectId || '').trim()
      : '';
    let effectiveProjectId = getEffectiveScopeProjectId();
    const explicitCoordId = String(extra?.coordinatorId || '').trim();
    const targetCoordId =
      explicitCoordId ||
      (boardSnapValid ? String(lastSnap.coordinator?.conversationId || '').trim() : '');
    const explicitKeyRaw = String(extra?.workspaceKey || extra?.scopeKey || '').trim();
    const boardKeyRaw = boardSnapValid ? String(lastSnap.scopeKey || '').trim() : '';
    const anchorKey = explicitKeyRaw || boardKeyRaw;
    const nonConvExplicitKey = Boolean(anchorKey && !/^conv:/i.test(anchorKey));
    const hasBoardProjectAnchor = Boolean(
      hasWs ||
        targetCoordId ||
        (boardProjectId && boardProjectId !== 'outside-of-project') ||
        nonConvExplicitKey,
    );
    let effectiveConvId = hostConvId;
    if (hostConvId && hostConvId !== targetCoordId) {
      if (stripUnmatchedHostConv && hasBoardProjectAnchor) {
        effectiveConvId = '';
        if (!hasWs && boardProjectId && boardProjectId !== 'outside-of-project') {
          effectiveProjectId = boardProjectId;
        }
      } else if (!hasWs && explicitCoordId) {
        const belongsToBoard = Boolean(
          boardSnapValid &&
            Array.isArray(lastSnap.threads) &&
            lastSnap.threads.some((th) => th && th.conversationId === hostConvId),
        );
        const sameBoardProject = Boolean(
          boardProjectId &&
            boardProjectId !== 'outside-of-project' &&
            hostProjectId &&
            boardProjectId === hostProjectId,
        );
        if (!belongsToBoard && !sameBoardProject) {
          effectiveConvId = '';
          if (boardProjectId && boardProjectId !== 'outside-of-project') {
            effectiveProjectId = boardProjectId;
          }
        }
      }
    }
    const base = {
      workspace,
      conversationId: effectiveConvId,
      projectId: effectiveProjectId,
    };
    if (boardSnapValid && lastSnap.scopeKey && !('workspaceKey' in extra)) {
      base.workspaceKey = lastSnap.scopeKey;
    }
    return {
      ...base,
      ...extra,
    };
  }

  function hideMigrationTransitionBanner() {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const elMigBanner = document.getElementById('migration-transition-banner');
    if (elMigBanner) elMigBanner.hidden = true;
  }

  function resetScopeOnWorkspaceChange(nextWs) {
    const cleanNext = String(nextWs || '');
    if (cleanNext === workspace) return false;
    workspace = cleanNext;
    scopeEpoch += 1;
    lastSnapScopeEpoch = -1;
    if (typeof clearBoardInitErrorCard === 'function') clearBoardInitErrorCard();
    if (typeof hideMigrationTransitionBanner === 'function') hideMigrationTransitionBanner();
    hostProjectId = '';
    manualPopoutConvId = '';
    lastBoardKey = '';
    if (typeof lastBoardHeaderKey !== 'undefined') lastBoardHeaderKey = '';
    if (typeof lastOverviewTopRenderKey !== 'undefined') lastOverviewTopRenderKey = '';
    if (typeof lastThreadsCardsRenderKey !== 'undefined') lastThreadsCardsRenderKey = '';
    if (typeof threadsCardsDirty !== 'undefined') threadsCardsDirty = false;
    if (typeof threadsCardsRenderedExpanded !== 'undefined') {
      threadsCardsRenderedExpanded = false;
    }
    if (typeof dispatchModelSelectDirty !== 'undefined') dispatchModelSelectDirty = true;
    if (typeof lastDispatchModelSelectKey !== 'undefined') lastDispatchModelSelectKey = '';
    if (typeof archivedVisibleLimit !== 'undefined') {
      archivedVisibleLimit = typeof ARCHIVED_PAGE_SIZE === 'number' ? ARCHIVED_PAGE_SIZE : 40;
    }
    if (typeof renderArchivedPane === 'function') {
      renderArchivedPane._visLimit = typeof ARCHIVED_PAGE_SIZE === 'number' ? ARCHIVED_PAGE_SIZE : 40;
      renderArchivedPane._renderKey = '';
    }
    if (typeof archivedFilterMode !== 'undefined') archivedFilterMode = 'all';
    if (typeof syncArchivedFilterBar === 'function') syncArchivedFilterBar(0, 0, 'all');
    lastHasGitRepo = null;
    threadOpenState.clear();
    expandedCustomDecisionIds.clear();
    decisionCustomDrafts.clear();
    decisionImeComposingIds.clear();
    deferredDecisionsList = null;
    lastDecisionsRenderKey = '';
    if (typeof expandedUserMsgIds !== 'undefined') expandedUserMsgIds.clear();
    if (typeof openTraceIds !== 'undefined') openTraceIds.clear();
    if (typeof closedLiveTraceIds !== 'undefined') closedLiveTraceIds.clear();
    if (typeof openSubDetailIds !== 'undefined') openSubDetailIds.clear();
    if (typeof pendingModelByThread !== 'undefined') pendingModelByThread.clear();
    if (typeof cachedArchivedThreads !== 'undefined') cachedArchivedThreads = [];
    if (typeof cachedArchivedScopeKey !== 'undefined') cachedArchivedScopeKey = '';
    if (typeof cachedArchivedDigest !== 'undefined') cachedArchivedDigest = '';
    if (typeof cachedArchivedLoaded !== 'undefined') cachedArchivedLoaded = false;
    if (typeof lastArchivedRenderKey !== 'undefined') lastArchivedRenderKey = '';
    if (typeof lastLibWtRenderKey !== 'undefined') lastLibWtRenderKey = '';
    if (typeof cancelingThreadIds !== 'undefined') cancelingThreadIds.clear();
    if (typeof resetSlashComposerState === 'function') {
      resetSlashComposerState({ resetCatalog: true });
    }
    if (typeof openThreadId !== 'undefined' && openThreadId) {
      closeThreadDrawer({ refresh: false });
    }
    if (typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId) {
      if (typeof closeThreadDrawer === 'function') closeThreadDrawer({ refresh: false });
    }
    if (typeof resetExternalCodexState === 'function') {
      resetExternalCodexState({ closePreview: false });
    }
    if (activeModalCtx && activeModalCtx.mode !== 'plugin_update') {
      closePtModal(true);
    }
    if (typeof settingsDirtyByUser !== 'undefined') settingsDirtyByUser = false;
    if (typeof wdDirtyByUser !== 'undefined') wdDirtyByUser = false;
    if (typeof codexDirtyByUser !== 'undefined') codexDirtyByUser = false;
    if (typeof resetSettingsRowDrafts === 'function') resetSettingsRowDrafts('project');
    clearToast();
    return true;
  }

  function resetScopeOnConversationChange(nextConvId) {
    const rawNext = String(nextConvId || '').trim();
    const cleanNext =
      rawNext && rawNext.length <= 200 && !/[\r\n\t\s]/.test(rawNext) ? rawNext : '';
    const hasWs = Boolean(String(workspace || '').trim());
    const prevHostId = lastHostConvId || getHostConvId();
    if (cleanNext) {
      eventHostConvId = cleanNext;
      lastSdkConvId =
        (typeof readRawSidecarConvId === 'function' ? readRawSidecarConvId() : '') ||
        lastSdkConvId;
    } else {
      eventHostConvId = '';
      lastSdkConvId =
        typeof readRawSidecarConvId === 'function' ? readRawSidecarConvId() : '';
    }
    manualPopoutConvId = '';
    lastBoardKey = '';
    if (!hasWs && cleanNext && cleanNext !== prevHostId) {
      scopeEpoch += 1;
      lastSnapScopeEpoch = -1;
      hostProjectId = '';
      const belongsToCurrentBoard = Boolean(
        lastSnap &&
          (lastSnap.coordinator?.conversationId === cleanNext ||
            (Array.isArray(lastSnap.threads) &&
              lastSnap.threads.some((th) => th && th.conversationId === cleanNext))),
      );
      if (!belongsToCurrentBoard) {
        if (typeof hideMigrationTransitionBanner === 'function') hideMigrationTransitionBanner();
        if (typeof cancelingThreadIds !== 'undefined') cancelingThreadIds.clear();
        if (typeof resetSlashComposerState === 'function') {
          resetSlashComposerState({ resetCatalog: true });
        }
        if (openThreadId || (typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId)) {
          closeThreadDrawer({ refresh: false });
        }
        if (typeof resetExternalCodexState === 'function') {
          resetExternalCodexState({ closePreview: false });
        }
        if (activeModalCtx && activeModalCtx.mode !== 'plugin_update') {
          closePtModal(true);
        }
        if (typeof settingsDirtyByUser !== 'undefined') settingsDirtyByUser = false;
        if (typeof wdDirtyByUser !== 'undefined') wdDirtyByUser = false;
        if (typeof codexDirtyByUser !== 'undefined') codexDirtyByUser = false;
        if (typeof resetSettingsRowDrafts === 'function') resetSettingsRowDrafts('project');
        clearToast({ onlyTone: 'err' });
      } else if (openThreadId && lastRenderedItems === null && !threadRefreshInFlight) {
        Promise.resolve().then(() => {
          if (openThreadId && lastRenderedItems === null && !threadRefreshInFlight) {
            refreshOpenThread(true, true);
          }
        });
      }
    }
  }

  // ---------- Host Theme Sync (Dark / Light, matching Swarm probe) ----------
  function syncThemeScheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background,#131416)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const target = lum > 0.5 ? 'light' : 'dark';
    if (document.documentElement.dataset.theme !== target) {
      document.documentElement.dataset.theme = target;
    }
  }

  window.addEventListener('message', (e) => {
    if (!e.data || (e.source && e.source !== window.parent && e.source !== window)) return;
    if (e.data.type === 'theme-change') {
      setTimeout(syncThemeScheme, 10);
      return;
    }
    if (e.data.type === 'conversation-change' || e.data.type === 'active-conversation-change') {
      const nextId = String(
        e.data.conversationId || e.data.payload?.conversationId || readRawSidecarConvId() || '',
      ).trim();
      const validId = normalizeValidConversationId(nextId);
      resetScopeOnConversationChange(validId);
      refreshBoard(true);
    }
  });
  new MutationObserver(syncThemeScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style', 'class'],
  });
  syncThemeScheme();

  function setLiveStatus(ok) {
    isLiveOk = ok;
    const t = L();
    elLivePill.classList.toggle('stale', !ok);
    elLiveLabel.textContent = ok ? t.liveOk : t.liveStale;
    elLivePill.title = ok ? t.liveTipOk : t.liveTipStale;
  }

  function computeCoordinatorUiState({
    coordConvId = '',
    hostConvId = '',
    hasLiveHostConvId = true,
    manualPopoutConvId: popoutConvId = '',
    threads = [],
  } = {}) {
    const coordId = String(coordConvId || '').trim();
    const hostId = String(hostConvId || '').trim();
    const popoutId = String(popoutConvId || '').trim();
    const list = Array.isArray(threads) ? threads : [];
    const hasCoord = Boolean(coordId);

    if (!hasCoord) {
      return {
        hasCoord: false,
        isOnCoordinator: false,
        away: false,
        cardCoordCalm: false,
        activeMainWorkerConvId: '',
        switchableHostConvId: '',
        showHeaderCoordBtn: false,
        showCardCoordBtn: false,
        showChatCoordBtn: false,
        showRebindBtn: false,
        highlightRebindBtn: false,
        goalCardClickable: false,
      };
    }

    const isWorkerId = (id) => Boolean(id && list.some((x) => x && x.conversationId === id));
    let isOnCoordinator = false;
    let away = false;
    let cardCoordCalm = false;
    let activeMainWorkerConvId = '';
    let switchableHostConvId = '';

    if (hasLiveHostConvId && hostId) {
      // Live host conversationId from sidecar SDK/events is authoritative
      if (hostId === coordId) {
        isOnCoordinator = true;
        away = false;
      } else {
        isOnCoordinator = false;
        away = true;
        if (isWorkerId(hostId)) {
          activeMainWorkerConvId = hostId;
        } else {
          switchableHostConvId = hostId;
        }
      }
    } else if (popoutId && popoutId !== coordId) {
      // Static URL fallback (or empty hostId): manualPopout tracks active worker popout
      isOnCoordinator = false;
      away = true;
      activeMainWorkerConvId = popoutId;
    } else if (hostId) {
      // Static URL fallback without popout
      if (hostId === coordId) {
        isOnCoordinator = true;
        away = false;
      } else {
        isOnCoordinator = false;
        away = true;
        if (isWorkerId(hostId)) {
          activeMainWorkerConvId = hostId;
        } else {
          switchableHostConvId = hostId;
        }
      }
    } else {
      // Unknown host session (hostConvId empty): never pretend to be on Coordinator;
      // keep a single calm non-highlighted "Open Coordinator" entry on the card only.
      isOnCoordinator = false;
      away = false;
      cardCoordCalm = true;
    }

    return {
      hasCoord: true,
      isOnCoordinator,
      away,
      cardCoordCalm,
      activeMainWorkerConvId,
      switchableHostConvId,
      // Never duplicate "Back to Coordinator" across header + card; hide all when confirmed on Coordinator.
      // Inline preview header (#btn-chat-coord) shows ONLY when confirmed away from Coordinator.
      showHeaderCoordBtn: false,
      showCardCoordBtn: !isOnCoordinator,
      showChatCoordBtn: away,
      showRebindBtn: true,
      highlightRebindBtn: Boolean(switchableHostConvId),
      goalCardClickable: !isOnCoordinator,
    };
  }

  function getCoordinatorUiState() {
    const liveHostId = getLiveHostConvId();
    return computeCoordinatorUiState({
      coordConvId: lastSnap?.coordinator?.conversationId || '',
      hostConvId: liveHostId || readParamConvId(),
      hasLiveHostConvId: Boolean(liveHostId),
      manualPopoutConvId,
      threads: lastSnap?.threads || cachedThreads || [],
    });
  }

  function getActiveMainWorkerConvId() {
    return getCoordinatorUiState().activeMainWorkerConvId;
  }

  function shortConvId(id) {
    const s = String(id || '').trim();
    if (!s) return '';
    return s.length > 16 ? `${s.slice(0, 8)}…${s.slice(-4)}` : s;
  }

  function getSwitchableHostConvId() {
    return getCoordinatorUiState().switchableHostConvId;
  }

  function updateCoordinatorControls() {
    const ui = getCoordinatorUiState();
    const t = L();

    if (elBtnOpenCoord) {
      elBtnOpenCoord.hidden = !ui.showHeaderCoordBtn;
      elBtnOpenCoord.classList.toggle('away', ui.away);
      elBtnOpenCoord.textContent = t.coordJumpBtn;
      elBtnOpenCoord.title = t.coordJumpTip;
    }

    if (elGoalCard) {
      elGoalCard.classList.toggle('clickable', ui.goalCardClickable);
    }

    if (elBtnCardCoord) {
      elBtnCardCoord.hidden = !ui.showCardCoordBtn;
      elBtnCardCoord.classList.toggle('away', ui.away);
      elBtnCardCoord.textContent = ui.cardCoordCalm ? t.coordCardOpen : t.coordCardBack;
      elBtnCardCoord.title = t.coordJumpTip;
    }

    if (elBtnRebindCoord) {
      elBtnRebindCoord.hidden = !ui.showRebindBtn;
      elBtnRebindCoord.classList.toggle('highlight', ui.highlightRebindBtn);
      elBtnRebindCoord.textContent = ui.highlightRebindBtn
        ? t.coordSwitchThisBtn
        : t.coordSwitchBtn;
      elBtnRebindCoord.title = ui.highlightRebindBtn ? t.coordSwitchThisTip : t.coordSwitchTip;
    }

    if (elBtnChatCoord) {
      const inExtReadOnly =
        typeof openExternalCodexSessionId !== 'undefined' && Boolean(openExternalCodexSessionId);
      elBtnChatCoord.hidden = inExtReadOnly || !ui.showChatCoordBtn;
      elBtnChatCoord.classList.toggle('away', ui.away);
      elBtnChatCoord.textContent = t.coordJumpBtn;
      elBtnChatCoord.title = t.coordJumpTip;
    }
  }

  function syncSendButtonState() {
    if (typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId) {
      if (typeof elChatInput !== 'undefined' && elChatInput) elChatInput.disabled = true;
      if (typeof elSendBtn !== 'undefined' && elSendBtn) elSendBtn.disabled = true;
      return;
    }
    const hasText = elChatInput.value.trim().length > 0;
    const isRunning = Boolean(
      openThreadObj &&
        !openThreadObj.archived &&
        (openThreadObj.runState === 'RUN_STATE_RUNNING' || openThreadObj.hasPendingBgTask === true),
    );
    const isCodexRunning =
      isRunning && typeof isCodexThread === 'function' && isCodexThread(openThreadObj);
    const t = L();
    if (elChatInput) {
      elChatInput.placeholder =
        (isCodexRunning ? t.codexRunningPlaceholder : '') ||
        t.composerPh ||
        elChatInput.placeholder ||
        '';
    }
    if (isRunning && !hasText) {
      const isCanceling = Boolean(
        typeof cancelingThreadIds !== 'undefined' &&
          openThreadObj?.threadId &&
          cancelingThreadIds.has(openThreadObj.threadId),
      );
      const canCancel = typeof supportsThreadCancel === 'function' ? supportsThreadCancel() : true;
      const stopTip = isCanceling
        ? t.stoppingThreadTip
        : canCancel
          ? t.stopThreadTip
          : t.stopThreadUnsupportedTip;
      elSendBtn.classList.remove('ready');
      elSendBtn.classList.toggle?.('is-blocked', false);
      elSendBtn.classList.add('running-stop');
      elSendBtn.classList.toggle?.('is-canceling', isCanceling);
      elSendBtn.disabled = isCanceling;
      if (elSendBtn.dataset) elSendBtn.dataset.mode = 'stop';
      if (!elSendBtn.querySelector?.('.stop-sq')) {
        elSendBtn.innerHTML = '<span class="stop-sq" aria-hidden="true"></span>';
      }
      elSendBtn.title = stopTip;
      elSendBtn.setAttribute?.('aria-label', stopTip);
    } else {
      elSendBtn.classList.remove('running-stop', 'is-canceling');
      elSendBtn.classList.toggle('ready', hasText && !isCodexRunning);
      elSendBtn.classList?.toggle?.('is-blocked', Boolean(isCodexRunning && hasText));
      elSendBtn.disabled = Boolean(typeof sendFollowUpInFlight !== 'undefined' && sendFollowUpInFlight);
      if (elSendBtn.dataset) elSendBtn.dataset.mode = 'send';
      if (elSendBtn.querySelector?.('.stop-sq') || !elSendBtn.querySelector?.('svg')) {
        elSendBtn.innerHTML = ICONS.arrowUp;
      }
      const sendBtnTip =
        isCodexRunning && hasText ? t.codexRunningFollowUpWarn || t.sendTip : t.sendTip;
      elSendBtn.title = sendBtnTip;
      elSendBtn.setAttribute?.('aria-label', sendBtnTip);
    }
  }

  // ---------- Live Global Locale Application ----------
  function applyLocale(nextLocale) {
    const target = I18N[nextLocale] ? nextLocale : 'en';
    const changed = target !== curLocale;
    curLocale = target;
    document.documentElement.lang = curLocale;
    const t = L();

    document.getElementById('lbl-tab-threads').textContent = t.tabThreads;
    document.getElementById('lbl-tab-library').textContent = t.tabLibrary;
    document.getElementById('lbl-tab-archived').textContent = t.tabArchived;
    if (typeof syncArchivedFilterBar === 'function') {
      const inlineArch = (lastSnap?.threads || cachedThreads || []).filter((x) => x && x.archived);
      const archSnapshot =
        inlineArch.length > 0
          ? inlineArch
          : typeof cachedArchivedThreads !== 'undefined' &&
              (!lastSnap?.scopeKey || !cachedArchivedScopeKey || cachedArchivedScopeKey === String(lastSnap.scopeKey))
            ? cachedArchivedThreads
            : [];
      const pendingSnapshotCount =
        typeof hasPendingCleanupWorktree === 'function'
          ? archSnapshot.filter(hasPendingCleanupWorktree).length
          : 0;
      const activeArchFilter =
        typeof archivedFilterMode !== 'undefined' ? archivedFilterMode : 'all';
      syncArchivedFilterBar(archSnapshot.length, pendingSnapshotCount, activeArchFilter);
    }
    setLiveStatus(isLiveOk);
    document.getElementById('lbl-new').textContent = t.newBtn;
    syncSettingsUpdateDot();
    if (typeof renderBoardDriftNotice === 'function') renderBoardDriftNotice();
    if (typeof renderBoardConflictNotice === 'function') renderBoardConflictNotice();
    if (typeof renderMigrationTransitionBanner === 'function' && lastSnap) {
      renderMigrationTransitionBanner(lastSnap);
    }
    if (settingsScreenOpen && typeof renderInstallGuardSettingsCard === 'function') {
      renderInstallGuardSettingsCard();
    }
    document.getElementById('btn-bind').textContent = t.bindBtn;
    document.getElementById('lbl-sort').textContent =
      sortMode === 'priority' ? t.sortPriority : t.sortRecent;

    if (!lastSnap) {
      const panelTitleEl = document.getElementById('panel-title');
      panelTitleEl.textContent = t.panelTitle;
      panelTitleEl.title = t.panelTitle;
      document.getElementById('goal-kicker-text').textContent = t.kickerProject;
      const goalTitleEl = document.getElementById('goal-title');
      goalTitleEl.textContent = t.defaultProjTitle;
      goalTitleEl.title = '';
      if (
        typeof boardInitErrorActive !== 'undefined' &&
        boardInitErrorActive &&
        typeof renderBoardInitErrorCard === 'function'
      ) {
        renderBoardInitErrorCard(
          typeof boardInitErrorMessage !== 'undefined' ? boardInitErrorMessage : '',
        );
      }
    }

    document.getElementById('lbl-drawer-title').textContent = t.drawerTitle;
    document.getElementById('btn-close-drawer').title = t.closeTip;
    document.getElementById('lbl-f-title').textContent = t.fTitle;
    document.getElementById('f-title').placeholder = t.fTitlePh;
    const lblFMode = document.getElementById('lbl-f-mode');
    if (lblFMode) lblFMode.textContent = t.fMode;
    const lblFEngine = document.getElementById('lbl-f-engine');
    if (lblFEngine) lblFEngine.textContent = t.fEngineLabel;
    document.getElementById('lbl-f-branch').textContent = t.fBranch;
    document.getElementById('lbl-f-model').textContent = t.fModel;
    const lblFTier = document.getElementById('lbl-f-tier');
    if (lblFTier) lblFTier.textContent = t.fTier;
    document.getElementById('lbl-f-prompt').textContent = t.fPrompt;
    document.getElementById('f-prompt').placeholder = t.fPromptPh;
    const submitBtn = document.getElementById('btn-submit-dispatch');
    if (!submitBtn.disabled) submitBtn.textContent = t.fSubmit;
    document.getElementById('btn-cancel-dispatch').textContent = t.fCancel;

    document.getElementById('lbl-lib-mem').textContent = supportsTopicMemory()
      ? t.memThinIndexTitle
      : t.libMem;
    const saveMemBtn = document.getElementById('btn-save-mem');
    if (saveMemBtn && !saveMemBtn.disabled) {
      saveMemBtn.textContent = memoryActiveView === 'index' ? t.libSave : t.memSaveTopicBtn;
    }
    const reloadMemBtn = document.getElementById('btn-reload-mem');
    if (reloadMemBtn) reloadMemBtn.textContent = t.libReload;
    document.getElementById('lbl-lib-wt').textContent = t.libWt;
    const lblTopics = document.getElementById('lbl-mem-topics');
    if (lblTopics) lblTopics.textContent = t.memTopicsTitle;
    if (elBtnMemNewTopic) elBtnMemNewTopic.textContent = t.memNewTopicBtn;
    if (elBtnMemBackIndex) elBtnMemBackIndex.textContent = t.memBackIndexBtn;
    if (elBtnMemDelTopic) elBtnMemDelTopic.textContent = t.memDeleteTopicBtn;
    const lblTopicId = document.getElementById('lbl-mem-topic-id');
    if (lblTopicId) lblTopicId.textContent = t.memTopicIdLabel;
    const lblTopicTitle = document.getElementById('lbl-mem-topic-title');
    if (lblTopicTitle) lblTopicTitle.textContent = t.memTopicTitleLabel;
    const lblTopicKw = document.getElementById('lbl-mem-topic-keywords');
    if (lblTopicKw) lblTopicKw.textContent = t.memTopicKeywordsLabel;
    const lblTopicSum = document.getElementById('lbl-mem-topic-summary');
    if (lblTopicSum) lblTopicSum.textContent = t.memTopicSummaryLabel;
    if (elMemTopicId) elMemTopicId.placeholder = t.memTopicIdPh;
    if (elMemTopicTitle) elMemTopicTitle.placeholder = t.memTopicTitlePh;
    if (elMemTopicKeywords) elMemTopicKeywords.placeholder = t.memTopicKeywordsPh;
    if (elMemTopicSummary) elMemTopicSummary.placeholder = t.memTopicSummaryPh;
    if (elMemDirtyPill) elMemDirtyPill.textContent = t.memDirtyTag;
    if (typeof renderMemoryUi === 'function' && memorySnapshot) {
      lastMemoryTopicsKey = '';
      renderMemoryUi({ syncInputs: false });
    }

    document.getElementById('lbl-back').textContent = t.backThreads;
    const syncBtn = document.getElementById('btn-sync-coord');
    if (!syncBtn.disabled) syncBtn.textContent = t.syncCoord;
    syncBtn.title = t.syncTip;
    document.getElementById('btn-archive-cur').textContent = t.actArchive;
    document.getElementById('btn-popout-cur').title = t.popoutTip;
    elChatInput.placeholder = t.composerPh;

    updateCoordinatorControls();
    syncSendButtonState();
    if (typeof isDispatchDrawerOpen === 'function' ? isDispatchDrawerOpen() : false) {
      populateDispatchModelSelect({ onlyIfChanged: true });
    } else if (typeof dispatchModelSelectDirty !== 'undefined') {
      dispatchModelSelectDirty = true;
    }
    if (settingsScreenOpen && elSettingsScreen) {
      renderSettingsScreen(false);
      renderUpdateCard();
    }
    if (
      typeof activeModalCtx !== 'undefined' &&
      activeModalCtx?.mode === 'plugin_update' &&
      !activeModalCtx.busy &&
      typeof renderPluginUpdateModalContent === 'function'
    ) {
      renderPluginUpdateModalContent();
    }

    if (changed) {
      if (typeof lastOverviewTopRenderKey !== 'undefined') lastOverviewTopRenderKey = '';
      if (lastSnap) renderBoard(lastSnap);
      if (
        typeof openExternalCodexSessionObj !== 'undefined' &&
        openExternalCodexSessionObj &&
        typeof renderExternalCodexHeader === 'function'
      ) {
        renderExternalCodexHeader(openExternalCodexSessionObj);
      } else if (openThreadObj) {
        renderThreadHeader(openThreadObj);
      }
      if (modelMenuOpen) renderModelMenu();
      if (typeof renderComposerSkillBar === 'function') renderComposerSkillBar();
      if (typeof renderHostCommandBanner === 'function') renderHostCommandBanner();
      if (slashMenuOpen && typeof renderSlashMenu === 'function') renderSlashMenu();
      if (
        (openThreadId ||
          (typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId)) &&
        Array.isArray(lastRenderedItems)
      ) {
        renderThreadItems(lastRenderedItems, false);
      }
      if (boardToastState.text) renderBoardToast('board');
      if (typeof threadToastState !== 'undefined' && threadToastState.text) {
        renderBoardToast('thread');
      }
    }
    return changed;
  }

  function renderBoardToast(target = 'board') {
    const isThread =
      target === 'thread' &&
      typeof threadToastState !== 'undefined' &&
      typeof elThreadToast !== 'undefined';
    const state = isThread ? threadToastState : boardToastState;
    const toastEl = isThread ? elThreadToast : elToast;
    if (!toastEl || !state) return;
    const toastBarEl =
      isThread && typeof elThreadToastBar !== 'undefined' ? elThreadToastBar : null;
    const detailEl = isThread
      ? typeof elThreadToastDetail !== 'undefined'
        ? elThreadToastDetail
        : null
      : elToastDetail;
    const detailMsgEl = isThread
      ? typeof elThreadToastDetailMsg !== 'undefined'
        ? elThreadToastDetailMsg
        : null
      : elToastDetailMsg;
    const detailCopyEl = isThread
      ? typeof elThreadToastDetailCopy !== 'undefined'
        ? elThreadToastDetailCopy
        : null
      : elToastDetailCopy;
    const detailCloseEl = isThread
      ? typeof elThreadToastDetailClose !== 'undefined'
        ? elThreadToastDetailClose
        : null
      : elToastDetailClose;
    const copyTimer = isThread
      ? typeof threadToastCopyResetTimer !== 'undefined'
        ? threadToastCopyResetTimer
        : null
      : toastCopyResetTimer;

    const text = state.text;
    const tone = state.tone;
    if (!text) {
      toastEl.className = 'toast';
      toastEl.textContent = '';
      toastEl.title = '';
      toastEl.removeAttribute?.('data-tone');
      toastEl.removeAttribute?.('aria-expanded');
      if (detailEl) {
        detailEl.hidden = true;
        detailEl.className = 'toast-detail';
      }
      if (detailMsgEl) detailMsgEl.textContent = '';
      if (toastBarEl) toastBarEl.hidden = true;
      return;
    }
    if (toastBarEl) toastBarEl.hidden = false;
    const t = L();
    const interactive = tone === 'err' || tone === 'warn' || text.length > 28;
    const cls = tone === 'err' ? 'toast err' : tone === 'warn' ? 'toast warn' : 'toast';
    toastEl.className = interactive ? `${cls} is-interactive` : cls;
    toastEl.setAttribute?.('data-tone', tone);
    toastEl.title = interactive ? `${text}\n(${t.toastExpandTip})` : text;
    if (interactive) {
      toastEl.setAttribute?.('aria-expanded', state.detailOpen ? 'true' : 'false');
      toastEl.innerHTML =
        `<button type="button" class="toast-msg-btn" data-toast-action="toggle" aria-expanded="${state.detailOpen ? 'true' : 'false'}" title="${esc(t.toastExpandTip)}">${esc(text)}</button>` +
        `<button type="button" class="toast-close-btn" data-toast-action="close" aria-label="${esc(t.toastCloseTip)}" title="${esc(t.toastCloseTip)}">×</button>`;
    } else {
      toastEl.removeAttribute?.('aria-expanded');
      toastEl.textContent = text;
    }
    if (detailEl) {
      detailEl.hidden = !state.detailOpen;
      detailEl.className =
        tone === 'err' ? 'toast-detail err' : tone === 'warn' ? 'toast-detail warn' : 'toast-detail';
    }
    if (detailMsgEl) detailMsgEl.textContent = text;
    if (detailCopyEl && !copyTimer) {
      detailCopyEl.textContent = t.toastCopyBtn;
    }
    if (detailCloseEl) {
      detailCloseEl.title = t.toastCloseTip;
      detailCloseEl.setAttribute?.('aria-label', t.toastCloseTip);
    }
  }

  function scheduleBoardToastTimer(durationMs, target = 'board') {
    const isThread = target === 'thread' && typeof threadToastState !== 'undefined';
    const state = isThread ? threadToastState : boardToastState;
    const clearTarget = isThread ? 'thread' : 'board';
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (!state.text || state.hoverPaused || state.detailOpen) {
      return;
    }
    if (state.persistent || durationMs === 0 || durationMs === Infinity || durationMs === null) {
      state.persistent = true;
      state.remainingMs = 0;
      state.expiresAt = 0;
      return;
    }
    const ms = Math.max(800, Number(durationMs) || 2400);
    state.remainingMs = ms;
    state.expiresAt = Date.now() + ms;
    state.timer = setTimeout(() => {
      state.timer = null;
      if (state.hoverPaused || state.detailOpen || state.persistent) return;
      clearToast({ target: clearTarget });
    }, ms);
  }

  function pauseBoardToastTimer(target = 'board') {
    const isThread = target === 'thread' && typeof threadToastState !== 'undefined';
    const state = isThread ? threadToastState : boardToastState;
    if (!state.text || state.hoverPaused) return;
    state.hoverPaused = true;
    if (!state.persistent && state.expiresAt > 0) {
      state.remainingMs = Math.max(800, state.expiresAt - Date.now());
    }
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  }

  function resumeBoardToastTimer(target = 'board') {
    const isThread = target === 'thread' && typeof threadToastState !== 'undefined';
    const state = isThread ? threadToastState : boardToastState;
    const channel = isThread ? 'thread' : 'board';
    if (!state.hoverPaused) return;
    state.hoverPaused = false;
    if (!state.text || state.detailOpen || state.persistent) return;
    scheduleBoardToastTimer(Math.max(800, state.remainingMs || 2400), channel);
  }

  function toggleToastDetail(forceOpen = null, target = 'board') {
    const isThread = target === 'thread' && typeof threadToastState !== 'undefined';
    const state = isThread ? threadToastState : boardToastState;
    const channel = isThread ? 'thread' : 'board';
    if (!state.text) return;
    const nextOpen =
      typeof forceOpen === 'boolean' ? forceOpen : !state.detailOpen;
    state.detailOpen = nextOpen;
    if (nextOpen) {
      if (!state.persistent && state.expiresAt > 0) {
        state.remainingMs = Math.max(1200, state.expiresAt - Date.now());
      }
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    } else if (!state.hoverPaused && !state.persistent) {
      scheduleBoardToastTimer(Math.max(1200, state.remainingMs || 2400), channel);
    }
    renderBoardToast(channel);
  }

  function clearToast({ onlyTone = '', target = 'all' } = {}) {
    const normOnlyTone = String(onlyTone || '').trim();
    const baseTargets = [elToast, elSettingsToast];
    const threadEl = typeof elThreadToast !== 'undefined' ? elThreadToast : null;
    const clearTargets =
      target === 'board'
        ? [elToast]
        : target === 'settings'
          ? [elSettingsToast]
          : target === 'thread'
            ? threadEl
              ? [threadEl]
              : []
            : threadEl
              ? [...baseTargets, threadEl]
              : baseTargets;

    if (clearTargets.includes(elToast)) {
      if (!normOnlyTone || boardToastState.tone === normOnlyTone) {
        if (boardToastState.timer) {
          clearTimeout(boardToastState.timer);
          boardToastState.timer = null;
        }
        if (toastCopyResetTimer) {
          clearTimeout(toastCopyResetTimer);
          toastCopyResetTimer = null;
        }
        boardToastState.text = '';
        boardToastState.tone = 'ok';
        boardToastState.persistent = false;
        boardToastState.expiresAt = 0;
        boardToastState.remainingMs = 0;
        boardToastState.hoverPaused = false;
        boardToastState.detailOpen = false;
        renderBoardToast('board');
      }
    }

    if (threadEl && clearTargets.includes(threadEl) && typeof threadToastState !== 'undefined') {
      if (!normOnlyTone || threadToastState.tone === normOnlyTone) {
        if (threadToastState.timer) {
          clearTimeout(threadToastState.timer);
          threadToastState.timer = null;
        }
        if (typeof threadToastCopyResetTimer !== 'undefined' && threadToastCopyResetTimer) {
          clearTimeout(threadToastCopyResetTimer);
          threadToastCopyResetTimer = null;
        }
        threadToastState.text = '';
        threadToastState.tone = 'ok';
        threadToastState.persistent = false;
        threadToastState.expiresAt = 0;
        threadToastState.remainingMs = 0;
        threadToastState.hoverPaused = false;
        threadToastState.detailOpen = false;
        renderBoardToast('thread');
      }
    }

    if (clearTargets.includes(elSettingsToast)) {
      if (!normOnlyTone || settingsToastState.tone === normOnlyTone) {
        if (settingsToastState.timer) {
          clearTimeout(settingsToastState.timer);
          settingsToastState.timer = null;
        }
        settingsToastState.text = '';
        settingsToastState.tone = 'ok';
        settingsToastState.expiresAt = 0;
        if (elSettingsToast) {
          elSettingsToast.textContent = '';
          elSettingsToast.title = '';
          elSettingsToast.className = 'toast';
        }
      }
    }
  }

  function clearExpiredToastOnRecovery({ prevLiveOk = true } = {}) {
    let cleared = false;
    const now = Date.now();
    const channels = [['board', boardToastState]];
    if (typeof threadToastState !== 'undefined' && typeof elThreadToast !== 'undefined') {
      channels.push(['thread', threadToastState]);
    }
    for (const [channel, state] of channels) {
      if (!state.text || state.hoverPaused || state.detailOpen || state.persistent) continue;
      if (!prevLiveOk && state.tone === 'err') {
        clearToast({ target: channel, onlyTone: 'err' });
        cleared = true;
      } else if (state.expiresAt > 0 && now >= state.expiresAt) {
        clearToast({ target: channel });
        cleared = true;
      }
    }
    return cleared;
  }

  function flashToast(msg, tone = 'ok', durationMs = 2400) {
    const text = String(msg || '').trim();
    const normTone = tone === 'err' ? 'err' : tone === 'warn' ? 'warn' : 'ok';
    const isPersistent = durationMs === 0 || durationMs === Infinity || durationMs === null;
    const effectiveDuration = isPersistent ? 0 : Math.max(800, Number(durationMs) || 2400);
    const useSettingsTarget = Boolean(settingsScreenOpen && elSettingsToast);
    const useThreadTarget = Boolean(
      !useSettingsTarget &&
        ((typeof openThreadId !== 'undefined' && openThreadId) ||
          (typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId)) &&
        typeof elThreadToast !== 'undefined' &&
        elThreadToast &&
        typeof threadToastState !== 'undefined' &&
        threadToastState &&
        (typeof elThreadScreen === 'undefined' || !elThreadScreen || !elThreadScreen.hidden),
    );
    if (!text) {
      clearToast({ target: useSettingsTarget ? 'settings' : useThreadTarget ? 'thread' : 'board' });
      return;
    }

    if (useSettingsTarget) {
      if (settingsToastState.timer) {
        clearTimeout(settingsToastState.timer);
        settingsToastState.timer = null;
      }
      const cls = normTone === 'err' ? 'toast err' : normTone === 'warn' ? 'toast warn' : 'toast';
      settingsToastState.text = text;
      settingsToastState.tone = normTone;
      settingsToastState.expiresAt = isPersistent ? 0 : Date.now() + effectiveDuration;
      elSettingsToast.className = cls;
      elSettingsToast.textContent = text;
      elSettingsToast.title = text;
      if (!isPersistent) {
        settingsToastState.timer = setTimeout(() => {
          settingsToastState.timer = null;
          clearToast({ target: 'settings' });
        }, effectiveDuration);
      }
      return;
    }

    if (useThreadTarget) {
      if (threadToastState.timer) {
        clearTimeout(threadToastState.timer);
        threadToastState.timer = null;
      }
      if (typeof threadToastCopyResetTimer !== 'undefined' && threadToastCopyResetTimer) {
        clearTimeout(threadToastCopyResetTimer);
        threadToastCopyResetTimer = null;
      }
      threadToastState.text = text;
      threadToastState.tone = normTone;
      threadToastState.persistent = isPersistent;
      threadToastState.hoverPaused = false;
      threadToastState.detailOpen = false;
      threadToastState.remainingMs = effectiveDuration;
      threadToastState.expiresAt = isPersistent ? 0 : Date.now() + effectiveDuration;
      renderBoardToast('thread');
      scheduleBoardToastTimer(effectiveDuration, 'thread');
      return;
    }

    if (boardToastState.timer) {
      clearTimeout(boardToastState.timer);
      boardToastState.timer = null;
    }
    if (toastCopyResetTimer) {
      clearTimeout(toastCopyResetTimer);
      toastCopyResetTimer = null;
    }
    boardToastState.text = text;
    boardToastState.tone = normTone;
    boardToastState.persistent = isPersistent;
    boardToastState.hoverPaused = false;
    boardToastState.detailOpen = false;
    boardToastState.remainingMs = effectiveDuration;
    boardToastState.expiresAt = isPersistent ? 0 : Date.now() + effectiveDuration;
    renderBoardToast('board');
    scheduleBoardToastTimer(effectiveDuration, 'board');
  }

  function showArchiveResultToast(res) {
    const t = L();
    if (!res || !res.ok) {
      flashToast(res?.error || t.archiveErrToast, 'err', 4200);
      return;
    }
    if (res.worktreeRemoved && res.branchDeleted) {
      flashToast(t.archivedWtAndBranchToast, 'ok', 2800);
    } else if (res.worktreeRemoved) {
      flashToast(t.archivedWtToast, 'ok', 2800);
    } else if (res.pruned) {
      flashToast(t.archivedPrunedToast, 'ok', 2800);
    } else if (res.skippedReason === 'uncommitted_changes') {
      flashToast(t.archivedKeptDirtyToast, 'warn', 4200);
    } else if (res.skippedReason === 'unmerged_commits') {
      flashToast(t.archivedKeptUnmergedToast, 'warn', 4200);
    } else if (res.worktreeError) {
      flashToast(t.archivedWtErrToast(res.worktreeError), 'warn', 4800);
    } else {
      flashToast(t.archivedToast, 'ok', 2200);
    }
  }

  function showCleanupResultToast(res) {
    const t = L();
    if (!res) {
      flashToast(t.cleanupErrToast, 'err', 4200);
      return;
    }
    if (res.worktreeRemoved && res.branchDeleted) {
      flashToast(t.cleanedWtAndBranchToast, 'ok', 2800);
    } else if (res.worktreeRemoved) {
      flashToast(t.cleanedWtToast, 'ok', 2800);
    } else if (res.pruned) {
      flashToast(t.cleanedPrunedToast, 'ok', 2800);
    } else if (res.skippedReason === 'uncommitted_changes') {
      flashToast(t.keptDirtyToast, 'warn', 4200);
    } else if (res.skippedReason === 'unmerged_commits') {
      flashToast(t.keptUnmergedToast, 'warn', 4200);
    } else if (!res.ok || res.worktreeError || res.error) {
      flashToast(res.worktreeError || res.error || t.cleanupErrToast, 'err', 4800);
    } else {
      flashToast(t.cleanedWtToast, 'ok', 2400);
    }
  }

  function syncModalConfirmButton() {
    if (!activeModalCtx) return;
    const t = L();
    if (activeModalCtx.mode === 'plugin_update') {
      elModalConfirm.className = 'btn-solid';
      elModalConfirm.textContent = activeModalCtx.busy ? t.updateApplyingBtn : t.updateModalConfirm;
      return;
    }
    if (activeModalCtx.mode === 'rebind_coordinator') {
      elModalConfirm.className = 'btn-solid';
      elModalConfirm.textContent = activeModalCtx.busy
        ? t.rebindModalSwitching
        : t.rebindModalConfirm;
      return;
    }
    if (activeModalCtx.mode === 'delete_topic') {
      elModalConfirm.className = 'btn-danger';
      elModalConfirm.textContent = activeModalCtx.busy ? t.modalWorking : t.memModalDelConfirm;
      return;
    }
    if (activeModalCtx.mode === 'archive_legacy_memory') {
      elModalConfirm.className = 'btn-solid';
      elModalConfirm.textContent = activeModalCtx.busy ? t.modalWorking : t.memModalArchiveConfirm;
      return;
    }
    if (activeModalCtx.mode === 'split_memory_coord') {
      elModalConfirm.className = 'btn-solid';
      elModalConfirm.textContent = activeModalCtx.busy ? t.modalWorking : t.memModalSplitConfirm;
      return;
    }
    if (activeModalCtx.mode === 'batch_archive_worktrees') {
      elModalConfirm.className = 'btn-solid';
      const cnt = Array.isArray(activeModalCtx.threadIds) ? activeModalCtx.threadIds.length : 0;
      elModalConfirm.textContent = activeModalCtx.busy
        ? t.batchArchiveModalWorking
        : t.batchArchiveModalConfirm(cnt);
      return;
    }
    if (activeModalCtx.mode === 'external_codex_archive') {
      elModalConfirm.className = 'btn-solid';
      const cnt = Array.isArray(activeModalCtx.sessionIds) ? activeModalCtx.sessionIds.length : 0;
      if (activeModalCtx.busy) {
        elModalConfirm.textContent = t.modalWorking;
      } else if (activeModalCtx.isBatch || cnt > 1) {
        elModalConfirm.textContent =
          typeof t.extCodexArchiveModalConfirmBatch === 'function'
            ? t.extCodexArchiveModalConfirmBatch(cnt)
            : `Archive All (${cnt})`;
      } else {
        elModalConfirm.textContent = t.extCodexArchiveModalConfirmSingle || 'Archive Locally';
      }
      return;
    }
    if (activeModalCtx.mode === 'split_legacy_topic') {
      elModalConfirm.className = 'btn-solid';
      elModalConfirm.textContent = activeModalCtx.busy ? t.modalWorking : t.memModalLegacySplitConfirm;
      return;
    }
    if (activeModalCtx.mode === 'codex_danger_sandbox') {
      elModalConfirm.className = 'btn-danger';
      elModalConfirm.textContent = activeModalCtx.busy ? t.modalWorking : t.codexDangerModalConfirm;
      return;
    }
    if (activeModalCtx.mode === 'codex_install') {
      elModalConfirm.className = 'btn-solid';
      elModalConfirm.textContent = activeModalCtx.busy
        ? t.codexInstallWorking
        : t.codexInstallModalConfirm;
      return;
    }
    const isForce = !elModalForceRow.hidden && elModalForceWt.checked;
    elModalConfirm.className = isForce ? 'btn-danger' : 'btn-solid';
    if (activeModalCtx.busy) {
      elModalConfirm.textContent = t.modalWorking;
      return;
    }
    if (activeModalCtx.mode === 'cleanup') {
      elModalConfirm.textContent = isForce ? t.modalCleanForceConfirm : t.modalCleanConfirm;
    } else {
      elModalConfirm.textContent = isForce ? t.modalArchiveForceConfirm : t.modalArchiveConfirm;
    }
  }

  function resetExtraModalBoxes() {
    if (typeof elModalRebindBox !== 'undefined' && elModalRebindBox) {
      elModalRebindBox.hidden = true;
    }
    if (typeof elRebindCreateBox !== 'undefined' && elRebindCreateBox) {
      elRebindCreateBox.hidden = true;
    }
    if (typeof elBtnRebindCreate !== 'undefined' && elBtnRebindCreate) {
      elBtnRebindCreate.disabled = false;
    }
    if (typeof elRebindEmptyCandidates !== 'undefined' && elRebindEmptyCandidates) {
      elRebindEmptyCandidates.hidden = true;
      elRebindEmptyCandidates.textContent = '';
    }
    if (typeof elModalBatchList !== 'undefined' && elModalBatchList) {
      elModalBatchList.hidden = true;
      elModalBatchList.innerHTML = '';
    }
    const modalRelBox =
      typeof document !== 'undefined' && typeof document.getElementById === 'function'
        ? document.getElementById('pt-modal-release-notes')
        : null;
    if (modalRelBox) {
      modalRelBox.hidden = true;
      const modalRelBody = document.getElementById('pt-modal-release-notes-body');
      const modalRelCommits = document.getElementById('pt-modal-commits-list');
      const modalRelTag = document.getElementById('pt-modal-release-notes-tag');
      const modalRelPre = document.getElementById('pt-modal-release-notes-pre');
      const modalRelLink = document.getElementById('pt-modal-release-notes-link');
      if (modalRelBody) modalRelBody.innerHTML = '';
      if (modalRelCommits) {
        modalRelCommits.hidden = true;
        modalRelCommits.innerHTML = '';
      }
      if (modalRelTag) {
        modalRelTag.hidden = true;
        modalRelTag.textContent = '';
      }
      if (modalRelPre) modalRelPre.hidden = true;
      if (modalRelLink) {
        modalRelLink.hidden = true;
        modalRelLink.removeAttribute?.('href');
        modalRelLink.href = '';
      }
    }
    if (typeof elModalCodexCopyRow !== 'undefined' && elModalCodexCopyRow) {
      elModalCodexCopyRow.hidden = true;
    }
  }

  function closePtModal(force = false) {
    if (!activeModalCtx) return;
    if (activeModalCtx.busy && !force) return;
    if (activeModalCtx.triggerBtn) {
      activeModalCtx.triggerBtn.disabled = false;
    }
    activeModalCtx = null;
    elModalBackdrop.hidden = true;
    if (typeof resetExtraModalBoxes === 'function') resetExtraModalBoxes();
    if (typeof elModalCodexCopyRow !== 'undefined' && elModalCodexCopyRow) {
      elModalCodexCopyRow.hidden = true;
    }
    elModalErr.hidden = true;
    elModalErr.textContent = '';
  }

  function validateRebindTargetId(rawTargetId, oldCoordId) {
    const t = L();
    const targetId = String(rawTargetId || '').trim();
    if (!targetId) return { ok: false, targetId: '', error: t.rebindErrEmpty };
    const formatOk =
      typeof isValidConversationIdFormat === 'function'
        ? isValidConversationIdFormat(targetId)
        : targetId.length <= 200 && !/[\r\n\t\s]/.test(targetId);
    if (!formatOk) {
      return { ok: false, targetId, error: t.rebindErrInvalidFormat };
    }
    if (oldCoordId && targetId === oldCoordId) {
      return { ok: false, targetId, error: t.rebindErrSame };
    }
    const allThreads = [
      ...(lastSnap?.threads || cachedThreads || []),
      ...(typeof cachedArchivedThreads !== 'undefined' ? cachedArchivedThreads : []),
    ];
    if (allThreads.some((x) => x.conversationId === targetId)) {
      return { ok: false, targetId, error: t.rebindErrWorker };
    }
    return { ok: true, targetId, error: '' };
  }

  function syncRebindModalPreview({ showEmptyError = false, preserveError = false } = {}) {
    if (!activeModalCtx || activeModalCtx.mode !== 'rebind_coordinator') return;
    const t = L();
    const rawVal = String(elModalRebindInput?.value || '').trim();
    const check = validateRebindTargetId(rawVal, activeModalCtx.oldCoordId);
    const matchedCand = (activeModalCtx.candidates || []).find((c) => c.id === rawVal) || null;
    if (elValRebindNew) {
      if (rawVal) {
        const display = matchedCand?.title
          ? `${matchedCand.title} (${shortConvId(rawVal)})`
          : shortConvId(rawVal);
        elValRebindNew.textContent = display;
        elValRebindNew.title = rawVal;
        elValRebindNew.classList.remove('is-placeholder');
      } else {
        elValRebindNew.textContent = t.rebindModalUnselected;
        elValRebindNew.title = '';
        elValRebindNew.classList.add('is-placeholder');
      }
    }
    if (!preserveError) {
      const showErr = !check.ok && (Boolean(rawVal) || showEmptyError);
      elModalErr.hidden = !showErr;
      elModalErr.textContent = showErr ? check.error : '';
    }
    if (!activeModalCtx.busy) {
      elModalConfirm.disabled = !check.ok;
    }
  }

  function syncRebindCreateBoxUi() {
    if (typeof elRebindCreateBox === 'undefined' || !elRebindCreateBox) return;
    const t = L();
    const canCreate =
      typeof supportsCreateAndRebindCoordinator === 'function' &&
      supportsCreateAndRebindCoordinator();
    elRebindCreateBox.hidden = !canCreate;
    if (!canCreate) return;
    if (typeof elLblRebindCreateTitle !== 'undefined' && elLblRebindCreateTitle) {
      elLblRebindCreateTitle.textContent = t.rebindCreateBoxTitle;
    }
    if (typeof elLblRebindCreateDesc !== 'undefined' && elLblRebindCreateDesc) {
      elLblRebindCreateDesc.textContent = t.rebindCreateBoxDesc;
    }
    if (typeof elBtnRebindCreate !== 'undefined' && elBtnRebindCreate) {
      const createBusy = Boolean(activeModalCtx?.createBusy);
      elBtnRebindCreate.textContent = createBusy ? t.rebindCreateWorking : t.rebindCreateBtn;
      elBtnRebindCreate.disabled = Boolean(activeModalCtx?.busy);
    }
  }

  function populateRebindCandidateSelect(
    candidates = [],
    selectedId = '',
    { loading = false } = {},
  ) {
    if (!elRebindSelectWrap || !elModalRebindSelect) return;
    const t = L();
    const list = Array.isArray(candidates) ? candidates : [];
    const canCreate =
      typeof supportsCreateAndRebindCoordinator === 'function' &&
      supportsCreateAndRebindCoordinator();
    if (!list.length) {
      elRebindSelectWrap.hidden = true;
      elModalRebindSelect.innerHTML = '';
      if (typeof elRebindEmptyCandidates !== 'undefined' && elRebindEmptyCandidates) {
        elRebindEmptyCandidates.hidden = false;
        elRebindEmptyCandidates.textContent = loading
          ? t.rebindCandidatesLoading
          : canCreate
            ? t.rebindCandidatesEmptyWithCreate
            : t.rebindCandidatesEmptyLegacy;
      }
      return;
    }
    if (typeof elRebindEmptyCandidates !== 'undefined' && elRebindEmptyCandidates) {
      elRebindEmptyCandidates.hidden = true;
      elRebindEmptyCandidates.textContent = '';
    }
    const optsHtml = [
      `<option value="">${esc(t.rebindModalSelectPlaceholder)}</option>`,
      ...list.map((c) => {
        const tags = [];
        if (c.isCurrentHost) tags.push(t.rebindModalCurrentTag);
        if (c.isRetired) tags.push(t.rebindModalRetiredTag);
        const tagSuffix = tags.length ? ` [${tags.join(' / ')}]` : '';
        const baseLabel = c.title ? `${c.title} (${shortConvId(c.id)})` : shortConvId(c.id);
        return `<option value="${esc(c.id)}">${esc(baseLabel + tagSuffix)}</option>`;
      }),
      `<option value="__manual__">${esc(t.rebindModalSelectManual)}</option>`,
    ];
    elModalRebindSelect.innerHTML = optsHtml.join('');
    const cleanSelected = String(selectedId || '').trim();
    if (cleanSelected && list.some((c) => c.id === cleanSelected)) {
      elModalRebindSelect.value = cleanSelected;
    } else if (cleanSelected) {
      elModalRebindSelect.value = '__manual__';
    } else {
      elModalRebindSelect.value = '';
    }
    elRebindSelectWrap.hidden = false;
  }

  async function triggerCreateAndRebindCoordinator() {
    if (!activeModalCtx || activeModalCtx.mode !== 'rebind_coordinator' || activeModalCtx.busy) {
      return;
    }
    const ctx = activeModalCtx;
    const reqEpoch = typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0;
    const t = L();
    if (
      typeof supportsCreateAndRebindCoordinator !== 'function' ||
      !supportsCreateAndRebindCoordinator()
    ) {
      elModalErr.hidden = false;
      elModalErr.textContent = t.rebindCreateUnsupportedErr;
      if (typeof flashToast === 'function') {
        flashToast(t.rebindCreateUnsupportedErr, 'err', 3600);
      }
      return;
    }
    ctx.busy = true;
    ctx.createBusy = true;
    elModalErr.hidden = true;
    elModalErr.textContent = '';
    elModalConfirm.disabled = true;
    elModalCancel.disabled = true;
    elModalClose.disabled = true;
    if (elModalRebindInput) elModalRebindInput.disabled = true;
    if (elModalRebindSelect) elModalRebindSelect.disabled = true;
    syncRebindCreateBoxUi();

    try {
      const targetWsKey = String(
        (typeof activeScopeKey !== 'undefined' ? activeScopeKey : '') || lastSnap?.scopeKey || '',
      ).trim();
      const targetCoordId = String(ctx.oldCoordId || '').trim();
      const liveHostId = typeof getHostConvId === 'function' ? getHostConvId() : '';
      const hasBoardAnchor = Boolean(
        (typeof workspace !== 'undefined' ? String(workspace || '').trim() : '') ||
          targetWsKey ||
          targetCoordId,
      );
      const res = await postApi(
        '/api/create_and_rebind_coordinator',
        '',
        buildScopePayload(
          {
            workspaceKey: targetWsKey,
            coordinatorId: targetCoordId,
            migrateActiveThreads: true,
            ...(hasBoardAnchor && liveHostId && liveHostId !== targetCoordId
              ? { conversationId: '' }
              : {}),
          },
          { stripUnmatchedHostConv: true },
        ),
        { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true },
      );
      const curEpoch = typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0;
      if (reqEpoch !== curEpoch) {
        if (activeModalCtx === ctx) closePtModal(true);
        return;
      }
      if (
        !res?.ok ||
        res.action !== 'create_and_rebind_coordinator' ||
        !res.coordinatorId
      ) {
        throw new Error(res?.error || L().rebindCreateErrToast);
      }
      const nextCoordId = String(res.coordinatorId || '').trim();
      const migratedCount = Number(res.migratedCount) || 0;
      if (activeModalCtx === ctx) {
        closePtModal(true);
      }
      manualPopoutConvId = '';
      lastBoardKey = '';
      loadedSettingsData = null;
      await refreshBoard(true);
      if (reqEpoch !== (typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0)) {
        return;
      }
      if (typeof loadSettingsData === 'function') {
        loadSettingsData({
          syncInputs: settingsScreenOpen && !settingsDirtyByUser && !isSettingsDraftDirty(),
        });
      }
      if (nextCoordId && typeof popoutToMainCanvas === 'function') {
        popoutToMainCanvas(nextCoordId);
      }
      flashToast(L().rebindCreateSuccessToast(migratedCount), 'ok', 3400);
    } catch (err) {
      ctx.busy = false;
      ctx.createBusy = false;
      const curEpoch = typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0;
      if (activeModalCtx === ctx && reqEpoch === curEpoch) {
        if (err?.isBackendMismatch && typeof markStaleBackendMismatch === 'function') {
          markStaleBackendMismatch(err.code || 'route_not_found');
        }
        const errMsg = err?.message || L().rebindCreateErrToast;
        elModalErr.hidden = false;
        elModalErr.textContent = errMsg;
        elModalCancel.disabled = false;
        elModalClose.disabled = false;
        if (elModalRebindInput) elModalRebindInput.disabled = false;
        if (elModalRebindSelect) elModalRebindSelect.disabled = false;
        syncRebindCreateBoxUi();
        syncRebindModalPreview({ showEmptyError: false, preserveError: true });
        if (typeof flashToast === 'function') {
          flashToast(errMsg, 'err', 4200);
        }
      }
    }
  }

  function openRebindCoordinatorModal(triggerBtn = null) {
    const coord = lastSnap?.coordinator || null;
    if (!coord || !coord.conversationId) return;
    if (typeof resetExtraModalBoxes === 'function') resetExtraModalBoxes();
    const t = L();
    const oldCoordId = String(coord.conversationId || '').trim();
    const ui =
      typeof getCoordinatorUiState === 'function'
        ? getCoordinatorUiState()
        : { switchableHostConvId: getSwitchableHostConvId(), activeMainWorkerConvId: '' };
    const switchableHostId = ui.switchableHostConvId || '';
    const hostConvId = typeof getHostConvId === 'function' ? getHostConvId() : '';
    const activeThreadsCount = (lastSnap?.threads || cachedThreads || []).filter(
      (x) => !x.archived,
    ).length;

    activeModalCtx = {
      mode: 'rebind_coordinator',
      oldCoordId,
      activeThreadsCount,
      candidates: [],
      triggerBtn,
      busy: false,
      createBusy: false,
      onDone: null,
    };

    elModalTitle.textContent = t.rebindModalTitle;
    elModalClose.title = t.closeTip;
    elModalCancel.textContent = t.fCancel;

    const headerMeta = resolveBoardHeaderDisplay(lastSnap);
    elModalThread.textContent = headerMeta.goalTitle || headerMeta.panelTitle || t.defaultProjTitle;

    const pills = [
      `<span class="wt-pill">${esc(t.rebindModalMigratePill(activeThreadsCount))}</span>`,
    ];
    if (lastSnap?.scopeKey) {
      pills.push(
        `<span class="pt-modal-path" title="${esc(lastSnap.scopeKey)}">${esc(lastSnap.scopeKey)}</span>`,
      );
    }
    elModalWtInfo.innerHTML = pills.join('');

    if (elModalRebindBox) elModalRebindBox.hidden = false;
    if (elLblRebindOld) elLblRebindOld.textContent = t.rebindModalOldLabel;
    if (elValRebindOld) {
      const oldTitle = stripCoordinatorPrefix(coord.title || '');
      elValRebindOld.textContent = oldTitle
        ? `${oldTitle} (${shortConvId(oldCoordId)})`
        : shortConvId(oldCoordId);
      elValRebindOld.title = oldCoordId;
    }
    if (elLblRebindNew) elLblRebindNew.textContent = t.rebindModalNewLabel;
    if (elLblRebindSelect) elLblRebindSelect.textContent = t.rebindModalSelectLabel;
    if (elLblRebindInput) elLblRebindInput.textContent = t.rebindModalInputLabel;
    if (elModalRebindInput) {
      elModalRebindInput.placeholder = t.rebindModalInputPh;
      elModalRebindInput.value = switchableHostId || '';
      elModalRebindInput.disabled = false;
    }
    if (elRebindHint) {
      elRebindHint.hidden = false;
      if (switchableHostId) {
        elRebindHint.textContent = t.rebindModalHostHint;
        elRebindHint.classList?.remove('is-guide');
      } else if (hostConvId && hostConvId === oldCoordId) {
        elRebindHint.textContent = t.rebindModalOnOldCoordHint;
        elRebindHint.classList?.add('is-guide');
      } else if (ui.activeMainWorkerConvId) {
        elRebindHint.textContent = t.rebindModalOnWorkerHint;
        elRebindHint.classList?.add('is-guide');
      } else {
        elRebindHint.textContent = t.rebindModalNoHostHint;
        elRebindHint.classList?.add('is-guide');
      }
    }
    syncRebindCreateBoxUi();
    populateRebindCandidateSelect([], switchableHostId, { loading: true });

    elModalWarn.hidden = false;
    elModalWarn.textContent = t.rebindModalNotice;
    elModalRemoveRow.hidden = true;
    elModalBranchRow.hidden = true;
    elModalForceRow.hidden = true;

    elModalErr.hidden = true;
    elModalErr.textContent = '';
    elModalCancel.disabled = false;
    elModalClose.disabled = false;
    if (elModalRebindSelect) elModalRebindSelect.disabled = false;

    syncModalConfirmButton();
    syncRebindModalPreview({ showEmptyError: false });
    elModalBackdrop.hidden = false;
    const canCreateFocus =
      typeof supportsCreateAndRebindCoordinator === 'function' &&
      supportsCreateAndRebindCoordinator() &&
      typeof elBtnRebindCreate !== 'undefined' &&
      elBtnRebindCreate &&
      !elRebindCreateBox?.hidden;
    (switchableHostId
      ? elModalConfirm
      : canCreateFocus
        ? elBtnRebindCreate
        : elModalRebindInput || elModalCancel
    ).focus();

    // Asynchronously load same-project non-worker candidate sessions without blocking modal open
    const modalRef = activeModalCtx;
    const reqEpoch = typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0;
    const qs = new URLSearchParams(
      buildScopePayload({
        workspaceKey: activeScopeKey || lastSnap?.scopeKey || '',
        coordinatorId: oldCoordId,
      }),
    );
    fetchJsonWithTimeout(
      `/api/coordinator_candidates?${qs}`,
      { method: 'GET' },
      { timeoutMs: API_READ_TIMEOUT_MS },
    )
      .then(({ data }) => {
        inspectServerInfo(data);
        const curEpoch = typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0;
        if (activeModalCtx !== modalRef || curEpoch !== reqEpoch || modalRef.busy) return;
        syncRebindCreateBoxUi();
        if (!data?.ok) {
          const curInput = String(elModalRebindInput?.value || '').trim();
          populateRebindCandidateSelect([], curInput, { loading: false });
          return;
        }
        modalRef.candidates = Array.isArray(data.candidates) ? data.candidates : [];
        if (typeof data.activeThreadCount === 'number') {
          modalRef.activeThreadsCount = data.activeThreadCount;
          const nextPills = [
            `<span class="wt-pill">${esc(L().rebindModalMigratePill(data.activeThreadCount))}</span>`,
          ];
          if (lastSnap?.scopeKey) {
            nextPills.push(
              `<span class="pt-modal-path" title="${esc(lastSnap.scopeKey)}">${esc(lastSnap.scopeKey)}</span>`,
            );
          }
          elModalWtInfo.innerHTML = nextPills.join('');
        }
        const curInput = String(elModalRebindInput?.value || '').trim();
        populateRebindCandidateSelect(modalRef.candidates, curInput, { loading: false });
        syncRebindModalPreview({
          showEmptyError: false,
          preserveError: !elModalErr.hidden,
        });
      })
      .catch(() => {
        const curEpoch = typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0;
        if (activeModalCtx !== modalRef || curEpoch !== reqEpoch || modalRef.busy) return;
        const curInput = String(elModalRebindInput?.value || '').trim();
        populateRebindCandidateSelect([], curInput, { loading: false });
      });
  }

  function resolveThreadDisplayId(th) {
    if (!th || typeof th !== 'object') return '';
    const rawLocalId = String(th.localId || th.displayId || '').trim();
    if (/^thr-\d+$/i.test(rawLocalId)) return rawLocalId.toLowerCase();
    if (th.threadId && !/^pt-[a-f0-9]+-/i.test(String(th.threadId))) {
      return String(th.threadId);
    }
    if (Number(th.projectSeq) > 0) {
      return `thr-${String(Number(th.projectSeq)).padStart(3, '0')}`;
    }
    return rawLocalId || String(th.threadId || '');
  }

  function isArchivableWorktreeThread(th) {
    if (!th || typeof th !== 'object') return false;
    if (th.archived) return false;
    if (!th.worktreePath) return false;
    if (!th.git || th.git.exists === false) return false;
    if (Boolean(th.canceledAt)) return false;
    if (
      th.waitingReason === 'confirm' ||
      th.waitingReason === 'error' ||
      Boolean(th.needsUserAction) ||
      (Boolean(th.codex?.abnormalExit) && !th.canceledAt)
    ) {
      return false;
    }
    if (th.watchdog?.stalled === true) return false;
    if (th.runState !== 'RUN_STATE_IDLE' || Boolean(th.hasPendingBgTask) || th.bucket === 'working') {
      return false;
    }
    const dirtyCount = Number(th.git.dirtyCount) || 0;
    if (dirtyCount !== 0) return false;
    const mergeMethod = String(th.git.mergeMethod || '').trim();
    return th.git.merged === true || (th.git.merged !== false && mergeMethod === 'cherry-pick');
  }

  function getArchivableWorktreeThreads(threads = null, snap = null) {
    const effectiveSnap =
      snap && typeof snap === 'object'
        ? snap
        : typeof lastSnap !== 'undefined'
          ? lastSnap
          : null;
    const list = Array.isArray(threads)
      ? threads
      : effectiveSnap?.threads || cachedThreads || [];
    const decisions = Array.isArray(effectiveSnap?.decisions) ? effectiveSnap.decisions : [];
    const blockedExplicitIds = new Set(
      decisions
        .filter((d) => d && d.source !== 'auto' && (!d.status || d.status === 'pending') && d.threadId)
        .map((d) => String(d.threadId).trim()),
    );
    return list
      .filter((th) => {
        if (!isArchivableWorktreeThread(th)) return false;
        if (blockedExplicitIds.has(String(th.threadId || '').trim())) return false;
        return true;
      })
      .sort((a, b) => {
        const seqDiff = (Number(a.projectSeq) || 0) - (Number(b.projectSeq) || 0);
        if (seqDiff !== 0) return seqDiff;
        return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
      });
  }

  function renderBatchArchiveModalListHtml(items = []) {
    const t = L();
    return items
      .map((th) => {
        const displayId = resolveThreadDisplayId(th);
        const branchName = String(th.git?.branch || th.branch || '').trim();
        const isCherry = Boolean(th.git?.merged && th.git?.mergeMethod === 'cherry-pick');
        const statusTag = isCherry ? t.modalStatusCherryPicked : t.modalStatusClean;
        return `
          <div class="pt-batch-item" data-thread-id="${esc(th.threadId || '')}">
            <div class="pt-batch-item-top">
              ${displayId ? `<span class="pt-batch-item-tid mono">${esc(displayId)}</span>` : ''}
              <span class="pt-batch-item-title" title="${esc(th.title || '')}">${esc(th.title || displayId)}</span>
            </div>
            <div class="pt-batch-item-meta">
              ${branchName ? `<span class="branch-pill">${ICONS.branch} <span>${esc(branchName)}</span></span>` : ''}
              <span class="wt-pill is-clean">${esc(statusTag)}</span>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function openBatchArchiveWorktreesModal({ triggerBtn = null } = {}) {
    const t = L();
    if (!supportsBatchArchiveWorktrees()) {
      flashToast(t.batchArchiveUnsupportedErr, 'warn', 4200);
      return false;
    }
    const coordId = String(lastSnap?.coordinator?.conversationId || '').trim();
    if (!coordId) {
      flashToast(t.batchArchiveNoCoordTip, 'warn', 3600);
      return false;
    }
    const archivable = getArchivableWorktreeThreads(
      lastSnap?.threads || cachedThreads || [],
      lastSnap,
    );
    if (!archivable.length) {
      flashToast(t.batchArchiveEmptyTip, 'warn', 3000);
      return false;
    }

    if (typeof resetExtraModalBoxes === 'function') resetExtraModalBoxes();
    activeModalCtx = {
      mode: 'batch_archive_worktrees',
      threadIds: archivable.map((th) => th.threadId).filter(Boolean),
      items: archivable,
      coordinatorId: coordId,
      triggerBtn,
      busy: false,
      onDone: null,
    };

    elModalTitle.textContent = t.batchArchiveModalTitle;
    elModalClose.title = t.closeTip;
    elModalCancel.textContent = t.fCancel;
    elModalThread.textContent = t.batchArchiveModalHeadline(archivable.length);

    const pills = [
      `<span class="wt-pill">${esc(t.batchArchiveModalSafePill)}</span>`,
      `<span class="tid-pill tabular">${esc(String(archivable.length))}</span>`,
    ];
    elModalWtInfo.innerHTML = pills.join('');

    if (elModalBatchList) {
      elModalBatchList.innerHTML = renderBatchArchiveModalListHtml(archivable);
      elModalBatchList.hidden = false;
    }

    elModalWarn.hidden = false;
    elModalWarn.textContent = t.batchArchiveModalNotice;
    elModalRemoveRow.hidden = true;
    elModalBranchRow.hidden = true;
    elModalForceRow.hidden = true;

    elModalErr.hidden = true;
    elModalErr.textContent = '';
    elModalConfirm.disabled = false;
    elModalCancel.disabled = false;
    elModalClose.disabled = false;

    syncModalConfirmButton();
    elModalBackdrop.hidden = false;
    elModalConfirm.focus();
    return true;
  }

  async function submitBatchArchiveWorktrees(ctx) {
    if (!supportsBatchArchiveWorktrees()) {
      throw new Error(L().batchArchiveUnsupportedErr);
    }
    await syncHostConversationScope();
    const res = await postApi(
      '/api/archive_ready_worktrees',
      '/api/archive_ready_worktrees_get',
      buildScopePayload(
        {
          coordinatorId: ctx?.coordinatorId || lastSnap?.coordinator?.conversationId || '',
          threadIds: Array.isArray(ctx?.threadIds) ? ctx.threadIds : [],
          locale: curLocale,
        },
        { stripUnmatchedHostConv: true },
      ),
      { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true },
    );
    if (!res?.ok || res.action !== 'coordinator_archive_worktrees') {
      if (res && Number(res.count) === 0) {
        lastBoardKey = '';
        refreshBoard(true);
      }
      throw new Error(res?.error || L().batchArchiveErrToast);
    }
    closePtModal(true);
    lastBoardKey = '';
    await refreshBoard(true);
    flashToast(
      L().batchArchiveSentToast(Number(res.count) || (ctx?.threadIds?.length || 0)),
      'ok',
      3600,
    );
    return res;
  }

  function renderExternalCodexBatchModalListHtml(sessions = []) {
    const t = L();
    const list = Array.isArray(sessions) ? sessions : [];
    const maxPreview = 80;
    const shown = list.slice(0, maxPreview);
    const overflow = Math.max(0, list.length - shown.length);
    const rows = shown
      .map((s) => {
        const sid = String(s?.sessionId || '').trim();
        const shortSid = sid ? sid.slice(0, 8) : '';
        const title = String(s?.title || shortSid || 'Codex').trim();
        const branchName = String(s?.branch || '').trim();
        const originLabel =
          String(s?.matchedVia || '') === 'worktree'
            ? t.extCodexOriginWorktree
            : t.extCodexOriginRepo;
        return `
          <div class="pt-batch-item" data-ext-sid="${esc(sid)}">
            <div class="pt-batch-item-top">
              ${shortSid ? `<span class="pt-batch-item-tid mono">${esc(shortSid)}</span>` : ''}
              <span class="pt-batch-item-title" title="${esc(title)}">${esc(title)}</span>
            </div>
            <div class="pt-batch-item-meta">
              ${branchName ? `<span class="branch-pill">${ICONS.branch} <span>${esc(branchName)}</span></span>` : ''}
              <span class="wt-pill">${esc(originLabel)}</span>
            </div>
          </div>
        `;
      })
      .join('');
    if (!overflow) return rows;
    const moreText =
      typeof t.extCodexArchiveModalOverflow === 'function'
        ? t.extCodexArchiveModalOverflow(overflow)
        : `+${overflow} more`;
    return `${rows}<div class="pt-batch-item"><div class="pt-batch-item-top"><span class="pt-batch-item-title">${esc(moreText)}</span></div></div>`;
  }

  function collectSafeExternalCodexEntries(rawList = [], { checkBusy = true } = {}) {
    const sidRe =
      typeof SAFE_CODEX_SESSION_ID_RE !== 'undefined'
        ? SAFE_CODEX_SESSION_ID_RE
        : /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
    const entries = [];
    const seen = new Set();
    for (const item of Array.isArray(rawList) ? rawList : []) {
      const obj = typeof item === 'string' ? { sessionId: item } : item;
      const sid = String(obj?.sessionId || '').trim();
      if (!sidRe.test(sid)) continue;
      const lower = sid.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      if (
        checkBusy &&
        typeof externalCodexBusySessionIds !== 'undefined' &&
        externalCodexBusySessionIds.has(lower)
      ) {
        return { blocked: true, entries: [] };
      }
      entries.push({ ...obj, sessionId: sid });
    }
    return { blocked: false, entries };
  }

  function mergeUniqueExternalSessions(primary = [], secondary = []) {
    const mergedMap = new Map();
    for (const s of [...primary, ...secondary]) {
      const k = String(s?.sessionId || '').trim().toLowerCase();
      if (k && !mergedMap.has(k)) mergedMap.set(k, s);
    }
    return [...mergedMap.values()];
  }

  function syncExternalCodexViewAfterMutation({ lowerSet, archived, archivedAt = '' }) {
    if (
      typeof openExternalCodexSessionId !== 'undefined' &&
      openExternalCodexSessionId &&
      lowerSet.has(openExternalCodexSessionId.toLowerCase()) &&
      typeof openExternalCodexSessionObj !== 'undefined' &&
      openExternalCodexSessionObj &&
      typeof renderExternalCodexHeader === 'function'
    ) {
      renderExternalCodexHeader({
        ...openExternalCodexSessionObj,
        archived: Boolean(archived),
        archivedAt: archived ? String(archivedAt || '') : '',
      });
    }
    lastExternalCodexRenderKey = '';
    if (typeof lastExternalCodexHeaderKey !== 'undefined') lastExternalCodexHeaderKey = '';
    if (typeof lastExternalCodexListKey !== 'undefined') lastExternalCodexListKey = '';
    if (typeof renderExternalCodexSection === 'function') {
      renderExternalCodexSection(lastSnap);
    }
  }

  function openExternalCodexArchiveModal({
    sessions = [],
    isBatch = false,
    triggerBtn = null,
    onDone = null,
  } = {}) {
    const t = L();
    if (typeof supportsExternalCodexArchive !== 'function' || !supportsExternalCodexArchive()) {
      flashToast(t.extCodexArchiveUnsupportedErr, 'warn', 4200);
      return false;
    }
    if (
      (typeof externalCodexArchiveMutationInFlight !== 'undefined' &&
        externalCodexArchiveMutationInFlight) ||
      activeModalCtx?.busy
    ) {
      return false;
    }
    const collected = collectSafeExternalCodexEntries(sessions, { checkBusy: true });
    if (collected.blocked || !collected.entries.length) return false;
    const validSessions = collected.entries;

    const batchMode = Boolean(isBatch || validSessions.length > 1);
    if (typeof resetExtraModalBoxes === 'function') resetExtraModalBoxes();
    activeModalCtx = {
      mode: 'external_codex_archive',
      sessionIds: validSessions.map((s) => s.sessionId),
      sessions: validSessions,
      isBatch: batchMode,
      triggerBtn,
      busy: false,
      onDone,
    };

    elModalTitle.textContent = batchMode
      ? t.extCodexArchiveModalTitleBatch
      : t.extCodexArchiveModalTitleSingle;
    elModalClose.title = t.closeTip;
    elModalCancel.textContent = t.fCancel;

    if (batchMode) {
      elModalThread.textContent =
        typeof t.extCodexArchiveModalHeadlineBatch === 'function'
          ? t.extCodexArchiveModalHeadlineBatch(validSessions.length)
          : `Archive ${validSessions.length} external Codex sessions locally?`;
      const pills = [
        `<span class="wt-pill">${esc(t.extCodexLocalArchivePill)}</span>`,
        `<span class="tid-pill tabular">${esc(String(validSessions.length))}</span>`,
      ];
      elModalWtInfo.innerHTML = pills.join('');
      if (elModalBatchList) {
        elModalBatchList.innerHTML = renderExternalCodexBatchModalListHtml(validSessions);
        elModalBatchList.hidden = false;
      }
    } else {
      const only = validSessions[0];
      const shortSid = only.sessionId.slice(0, 8);
      const titleStr = String(only.title || shortSid || 'Codex').trim();
      elModalThread.textContent = `[${shortSid}] ${titleStr}`;
      const pills = [`<span class="wt-pill">${esc(t.extCodexLocalArchivePill)}</span>`];
      if (only.branch) {
        pills.push(`<span class="branch-pill">${ICONS.branch} <span>${esc(only.branch)}</span></span>`);
      }
      const originLabel =
        String(only.matchedVia || '') === 'worktree'
          ? t.extCodexOriginWorktree
          : t.extCodexOriginRepo;
      pills.push(`<span class="tid-pill">${esc(originLabel)}</span>`);
      elModalWtInfo.innerHTML = pills.join('');
    }

    elModalWarn.hidden = false;
    elModalWarn.textContent = t.extCodexArchiveModalNotice;
    elModalRemoveRow.hidden = true;
    elModalBranchRow.hidden = true;
    elModalForceRow.hidden = true;

    elModalErr.hidden = true;
    elModalErr.textContent = '';
    elModalConfirm.disabled = false;
    elModalCancel.disabled = false;
    elModalClose.disabled = false;

    syncModalConfirmButton();
    elModalBackdrop.hidden = false;
    elModalConfirm.focus();
    return true;
  }

  function applyExternalCodexArchiveLocalState(archivedIds = [], res = null) {
    const idList = Array.isArray(archivedIds) ? archivedIds : [];
    const lowerSet = new Set(
      idList.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean),
    );
    if (!lowerSet.size) return;

    const archivedAtIso = String(res?.archivedAt || new Date().toISOString());
    const movedSessions = [];
    const nextActive = [];
    for (const sess of Array.isArray(externalCodexSessions) ? externalCodexSessions : []) {
      const sidLower = String(sess?.sessionId || '').trim().toLowerCase();
      if (sidLower && lowerSet.has(sidLower)) {
        movedSessions.push({
          ...sess,
          archived: true,
          archivedAt: archivedAtIso,
        });
      } else {
        nextActive.push(sess);
      }
    }
    externalCodexSessions = nextActive;
    if (typeof externalCodexActiveCount === 'number') {
      externalCodexActiveCount = nextActive.length;
    }
    if (typeof externalCodexArchivedCount === 'number') {
      if (res && Number.isFinite(Number(res.archivedCount))) {
        externalCodexArchivedCount = Math.max(0, Number(res.archivedCount));
      } else {
        externalCodexArchivedCount = Math.max(
          movedSessions.length,
          externalCodexArchivedCount + movedSessions.length,
        );
      }
    }

    if (
      typeof externalCodexArchivedLoaded !== 'undefined' &&
      externalCodexArchivedLoaded &&
      movedSessions.length
    ) {
      const existingArch = Array.isArray(externalCodexArchivedSessions)
        ? externalCodexArchivedSessions
        : [];
      externalCodexArchivedSessions = mergeUniqueExternalSessions(movedSessions, existingArch);
    }

    syncExternalCodexViewAfterMutation({
      lowerSet,
      archived: true,
      archivedAt: archivedAtIso,
    });
  }

  function applyExternalCodexUnarchiveLocalState(unarchivedIds = [], res = null) {
    const idList = Array.isArray(unarchivedIds) ? unarchivedIds : [];
    const lowerSet = new Set(
      idList.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean),
    );
    if (!lowerSet.size) return;

    const restoredForActive = [];
    const nextArchived = [];
    const prevArchivedList =
      typeof externalCodexArchivedSessions !== 'undefined' &&
      Array.isArray(externalCodexArchivedSessions)
        ? externalCodexArchivedSessions
        : [];
    for (const sess of prevArchivedList) {
      const sidLower = String(sess?.sessionId || '').trim().toLowerCase();
      if (sidLower && lowerSet.has(sidLower)) {
        if (!sess.missingOnDisk) {
          restoredForActive.push({
            ...sess,
            archived: false,
            archivedAt: '',
          });
        }
      } else {
        nextArchived.push(sess);
      }
    }
    if (typeof externalCodexArchivedLoaded !== 'undefined' && externalCodexArchivedLoaded) {
      externalCodexArchivedSessions = nextArchived;
    }

    if (
      !restoredForActive.length &&
      typeof openExternalCodexSessionId !== 'undefined' &&
      openExternalCodexSessionId &&
      lowerSet.has(openExternalCodexSessionId.toLowerCase()) &&
      typeof openExternalCodexSessionObj !== 'undefined' &&
      openExternalCodexSessionObj &&
      !openExternalCodexSessionObj.missingOnDisk
    ) {
      restoredForActive.push({
        ...openExternalCodexSessionObj,
        archived: false,
        archivedAt: '',
      });
    }

    if (restoredForActive.length && externalCodexLoaded) {
      externalCodexSessions = mergeUniqueExternalSessions(
        restoredForActive,
        Array.isArray(externalCodexSessions) ? externalCodexSessions : [],
      ).sort((a, b) => {
        const tb = Date.parse(b?.updatedAt || b?.createdAt || '') || 0;
        const ta = Date.parse(a?.updatedAt || a?.createdAt || '') || 0;
        if (tb !== ta) return tb - ta;
        return String(b?.sessionId || '').localeCompare(String(a?.sessionId || ''));
      });
      if (typeof externalCodexActiveCount === 'number') {
        externalCodexActiveCount = externalCodexSessions.length;
      }
    }

    if (typeof externalCodexArchivedCount === 'number') {
      if (res && Number.isFinite(Number(res.archivedCount))) {
        externalCodexArchivedCount = Math.max(0, Number(res.archivedCount));
      } else if (typeof externalCodexArchivedLoaded !== 'undefined' && externalCodexArchivedLoaded) {
        externalCodexArchivedCount = nextArchived.length;
      } else {
        externalCodexArchivedCount = Math.max(0, externalCodexArchivedCount - lowerSet.size);
      }
    }

    syncExternalCodexViewAfterMutation({ lowerSet, archived: false });
  }

  async function submitExternalCodexArchiveModal(ctx) {
    const t = L();
    if (typeof supportsExternalCodexArchive !== 'function' || !supportsExternalCodexArchive()) {
      throw new Error(t.extCodexArchiveUnsupportedErr);
    }
    const ids = Array.isArray(ctx?.sessionIds) ? ctx.sessionIds.filter(Boolean) : [];
    if (!ids.length) {
      if (activeModalCtx === ctx) closePtModal(true);
      return null;
    }
    if (
      typeof externalCodexArchiveMutationInFlight !== 'undefined' &&
      externalCodexArchiveMutationInFlight
    ) {
      return null;
    }
    const reqEpoch = typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0;
    const myToken =
      typeof externalCodexMutationToken === 'number'
        ? externalCodexMutationToken
        : 0;
    if (typeof externalCodexArchiveMutationInFlight !== 'undefined') {
      externalCodexArchiveMutationInFlight = true;
    }
    const addedLower = [];
    if (typeof externalCodexBusySessionIds !== 'undefined') {
      for (const id of ids) {
        const lower = String(id || '').trim().toLowerCase();
        if (lower && !externalCodexBusySessionIds.has(lower)) {
          externalCodexBusySessionIds.add(lower);
          addedLower.push(lower);
        }
      }
    }

    try {
      await syncHostConversationScope();
      const curEpochAfterSync = typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0;
      if (reqEpoch !== curEpochAfterSync || activeModalCtx !== ctx) {
        if (activeModalCtx === ctx) closePtModal(true);
        return null;
      }

      const body = !ctx.isBatch && ids.length === 1 ? { sessionId: ids[0] } : { sessionIds: ids };
      const res = await postApi(
        '/api/external_codex_archive',
        '',
        buildScopePayload(body, { stripUnmatchedHostConv: true }),
        { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true },
      );

      const curEpochAfterPost = typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0;
      if (reqEpoch !== curEpochAfterPost) {
        if (activeModalCtx === ctx) closePtModal(true);
        return null;
      }
      if (!res || !res.ok || res.action !== 'external_codex_archive') {
        throw new Error(res?.error || L().extCodexArchiveErrToast);
      }

      if (activeModalCtx === ctx) closePtModal(true);
      const effectiveIds =
        Array.isArray(res.archivedIds) && res.archivedIds.length ? res.archivedIds : ids;
      applyExternalCodexArchiveLocalState(effectiveIds, res);
      if (typeof ctx.onDone === 'function') await ctx.onDone(res);
      const countDone =
        Array.isArray(res.newlyArchivedIds) && res.newlyArchivedIds.length > 0
          ? res.newlyArchivedIds.length
          : effectiveIds.length;
      flashToast(
        ctx.isBatch || ids.length > 1
          ? L().extCodexArchiveSuccessBatchToast(countDone)
          : L().extCodexArchiveSuccessSingleToast,
        'ok',
        3400,
      );
      return res;
    } finally {
      if (
        typeof externalCodexMutationToken !== 'number' ||
        myToken === externalCodexMutationToken
      ) {
        if (typeof externalCodexArchiveMutationInFlight !== 'undefined') {
          externalCodexArchiveMutationInFlight = false;
        }
        if (typeof externalCodexBusySessionIds !== 'undefined') {
          for (const lower of addedLower) externalCodexBusySessionIds.delete(lower);
        }
      }
    }
  }

  async function unarchiveExternalCodexSessionsRequest(
    rawIds = [],
    { triggerBtn = null, isBatch = false, onDone = null } = {},
  ) {
    const t = L();
    if (typeof supportsExternalCodexArchive !== 'function' || !supportsExternalCodexArchive()) {
      flashToast(t.extCodexArchiveUnsupportedErr, 'warn', 4200);
      return null;
    }
    const collected = collectSafeExternalCodexEntries(rawIds, { checkBusy: true });
    if (collected.blocked || !collected.entries.length) return null;
    const cleanIds = collected.entries.map((e) => e.sessionId);
    if (
      typeof externalCodexArchiveMutationInFlight !== 'undefined' &&
      externalCodexArchiveMutationInFlight
    ) {
      return null;
    }

    const batchMode = Boolean(isBatch || cleanIds.length > 1);
    const reqEpoch = typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0;
    const myToken =
      typeof externalCodexMutationToken === 'number'
        ? externalCodexMutationToken
        : 0;
    if (batchMode && typeof externalCodexArchiveMutationInFlight !== 'undefined') {
      externalCodexArchiveMutationInFlight = true;
    }
    const addedLower = [];
    if (typeof externalCodexBusySessionIds !== 'undefined') {
      for (const id of cleanIds) {
        const lower = id.toLowerCase();
        externalCodexBusySessionIds.add(lower);
        addedLower.push(lower);
      }
    }
    if (triggerBtn) triggerBtn.disabled = true;
    if (typeof renderExternalCodexSection === 'function') {
      lastExternalCodexRenderKey = '';
      renderExternalCodexSection(lastSnap);
    }

    try {
      await syncHostConversationScope();
      if (reqEpoch !== (typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0)) {
        return null;
      }

      const body = !batchMode && cleanIds.length === 1 ? { sessionId: cleanIds[0] } : { sessionIds: cleanIds };
      const res = await postApi(
        '/api/external_codex_unarchive',
        '',
        buildScopePayload(body, { stripUnmatchedHostConv: true }),
        { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true },
      );

      if (reqEpoch !== (typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0)) {
        return null;
      }
      if (!res || !res.ok || res.action !== 'external_codex_unarchive') {
        throw new Error(res?.error || L().extCodexUnarchiveErrToast);
      }

      const effectiveIds =
        Array.isArray(res.unarchivedIds) && res.unarchivedIds.length
          ? res.unarchivedIds
          : cleanIds;
      applyExternalCodexUnarchiveLocalState(effectiveIds, res);
      if (typeof onDone === 'function') await onDone(res);
      const countDone =
        Array.isArray(res.newlyUnarchivedIds) && res.newlyUnarchivedIds.length > 0
          ? res.newlyUnarchivedIds.length
          : effectiveIds.length;
      flashToast(
        batchMode
          ? L().extCodexUnarchiveSuccessBatchToast(countDone)
          : L().extCodexUnarchiveSuccessSingleToast,
        'ok',
        3200,
      );
      return res;
    } catch (err) {
      if (reqEpoch === (typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0)) {
        flashToast(err?.message || L().extCodexUnarchiveErrToast, 'err', 4200);
      }
      return null;
    } finally {
      const stillSameToken =
        typeof externalCodexMutationToken !== 'number' ||
        myToken === externalCodexMutationToken;
      if (stillSameToken) {
        if (batchMode && typeof externalCodexArchiveMutationInFlight !== 'undefined') {
          externalCodexArchiveMutationInFlight = false;
        }
        if (typeof externalCodexBusySessionIds !== 'undefined') {
          for (const lower of addedLower) externalCodexBusySessionIds.delete(lower);
        }
      }
      if (reqEpoch === (typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0)) {
        if (triggerBtn) triggerBtn.disabled = false;
        if (
          typeof openExternalCodexSessionId !== 'undefined' &&
          openExternalCodexSessionId &&
          typeof openExternalCodexSessionObj !== 'undefined' &&
          openExternalCodexSessionObj &&
          typeof renderExternalCodexHeader === 'function'
        ) {
          renderExternalCodexHeader(openExternalCodexSessionObj);
        }
        if (typeof renderExternalCodexSection === 'function') {
          lastExternalCodexRenderKey = '';
          renderExternalCodexSection(lastSnap);
        }
      }
    }
  }

  function openWorktreeModal({ mode, thread, triggerBtn = null, onDone = null }) {
    if (typeof resetExtraModalBoxes === 'function') {
      resetExtraModalBoxes();
    } else {
      if (elModalRebindBox) elModalRebindBox.hidden = true;
      if (typeof elModalBatchList !== 'undefined' && elModalBatchList) {
        elModalBatchList.hidden = true;
        elModalBatchList.innerHTML = '';
      }
    }
    const t = L();
    const dirtyCount = Number(thread.git?.dirtyCount) || 0;
    const aheadCount = Number(thread.git?.aheadCount) || 0;
    const wtExists = thread.git ? thread.git.exists !== false : true;
    const isCherryPicked = Boolean(thread.git?.merged && thread.git?.mergeMethod === 'cherry-pick');
    const isMerged =
      typeof thread.git?.merged === 'boolean' ? thread.git.merged : aheadCount === 0;
    const unmergedAheadCount = isMerged ? 0 : aheadCount;
    const isDirtyOrUnmerged = wtExists && (dirtyCount > 0 || unmergedAheadCount > 0);
    const branchName = thread.git?.branch || thread.branch || '';

    activeModalCtx = {
      mode,
      thread,
      triggerBtn,
      busy: false,
      onDone,
    };

    elModalTitle.textContent = mode === 'cleanup' ? t.modalCleanTitle : t.modalArchiveTitle;
    elModalClose.title = t.closeTip;
    elModalCancel.textContent = t.fCancel;
    const modalDisplayId =
      typeof resolveThreadDisplayId === 'function'
        ? resolveThreadDisplayId(thread)
        : thread.displayId || '';
    elModalThread.textContent = modalDisplayId
      ? `[${modalDisplayId}] ${thread.title || ''}`
      : thread.title || '';

    const pills = [];
    if (branchName) {
      pills.push(`<span class="branch-pill">${ICONS.branch} <span>${esc(branchName)}</span></span>`);
    }
    if (!wtExists) {
      pills.push(`<span class="wt-pill">${esc(t.modalStatusMissing)}</span>`);
    } else if (isDirtyOrUnmerged) {
      if (unmergedAheadCount > 0) {
        pills.push(`<span class="commit-pill">${esc(t.subCommits(unmergedAheadCount))}</span>`);
      } else if (isCherryPicked) {
        pills.push(`<span class="wt-pill">${esc(t.wtCherryPicked)}</span>`);
      }
      if (dirtyCount > 0) pills.push(`<span class="dirty-pill">${esc(t.subDirty(dirtyCount))}</span>`);
    } else if (isCherryPicked) {
      pills.push(`<span class="wt-pill">${esc(t.wtClean)}</span>`);
      pills.push(`<span class="wt-pill">${esc(t.wtCherryPicked)}</span>`);
    } else {
      pills.push(`<span class="wt-pill">${esc(t.modalStatusClean)}</span>`);
    }
    if (thread.worktreePath) {
      pills.push(`<span class="pt-modal-path" title="${esc(thread.worktreePath)}">${esc(thread.worktreePath)}</span>`);
    }
    elModalWtInfo.innerHTML = pills.join('');

    if (isDirtyOrUnmerged) {
      elModalWarn.hidden = false;
      elModalWarn.textContent = t.modalWarnDirtyUnmerged(dirtyCount, unmergedAheadCount);
    } else {
      elModalWarn.hidden = true;
      elModalWarn.textContent = '';
    }

    if (mode === 'archive') {
      elModalRemoveRow.hidden = false;
      elModalRemoveWt.checked = !isDirtyOrUnmerged;
      elLblModalRemoveWt.textContent = t.modalRemoveWtOpt;
      elModalBranchRow.hidden = true;
    } else {
      elModalRemoveRow.hidden = true;
      elModalRemoveWt.checked = true;
      elModalBranchRow.hidden = !branchName;
      elModalDelBranch.checked = true;
      elLblModalDelBranch.textContent = t.modalDelBranchOpt;
    }

    if (isDirtyOrUnmerged) {
      elModalForceRow.hidden = false;
      elModalForceWt.checked = false;
      elLblModalForceWt.textContent = t.modalForceWtOpt;
    } else {
      elModalForceRow.hidden = true;
      elModalForceWt.checked = false;
    }

    elModalErr.hidden = true;
    elModalErr.textContent = '';
    elModalConfirm.disabled = false;
    elModalCancel.disabled = false;
    elModalClose.disabled = false;
    elModalRemoveWt.disabled = false;
    elModalDelBranch.disabled = false;
    elModalForceWt.disabled = false;

    syncModalConfirmButton();
    elModalBackdrop.hidden = false;
    (isDirtyOrUnmerged ? elModalCancel : elModalConfirm).focus();
  }

  async function requestArchiveThread(th, { triggerBtn = null, onArchived = null } = {}) {
    if (!th || !th.threadId) return;
    if (!th.worktreePath) {
      if (triggerBtn) triggerBtn.disabled = true;
      try {
        const res = await postApi(
          '/api/archive',
          '/api/archive_get',
          buildScopePayload(
            {
              threadId: th.threadId,
              removeWorktree: false,
            },
            { stripUnmatchedHostConv: true },
          ),
        );
        lastBoardKey = '';
        if (res?.ok && typeof onArchived === 'function') await onArchived(res);
        await refreshBoard(true);
        showArchiveResultToast(res);
      } catch (err) {
        flashToast(err?.message || L().archiveErrToast, 'err', 4200);
      } finally {
        if (triggerBtn) triggerBtn.disabled = false;
      }
      return;
    }
    openWorktreeModal({
      mode: 'archive',
      thread: th,
      triggerBtn,
      onDone: onArchived,
    });
  }

  function requestCleanWorktree(th, { triggerBtn = null, onCleaned = null } = {}) {
    if (!th || !th.threadId || !th.worktreePath) return;
    openWorktreeModal({
      mode: 'cleanup',
      thread: th,
      triggerBtn,
      onDone: onCleaned,
    });
  }

  function relTime(isoStr) {
    if (!isoStr) return '';
    const nowMs =
      arguments.length > 1 && Number.isFinite(Number(arguments[1]))
        ? Number(arguments[1])
        : Date.now();
    const ms = nowMs - Date.parse(isoStr);
    if (!Number.isFinite(ms) || ms < 0) return L().justNow;
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return L().justNow;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h`;
    return `${Math.floor(hr / 24)}d`;
  }

  function relTimeAgo(isoStr) {
    if (!isoStr) return '';
    const t = L();
    const nowMs =
      arguments.length > 1 && Number.isFinite(Number(arguments[1]))
        ? Number(arguments[1])
        : Date.now();
    const ms = nowMs - Date.parse(isoStr);
    if (!Number.isFinite(ms) || ms < 0) return t.justNowAgo;
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return t.justNowAgo;
    const min = Math.floor(sec / 60);
    if (min < 60) return t.agoTime(min, 'm');
    const hr = Math.floor(min / 60);
    if (hr < 24) return t.agoTime(hr, 'h');
    return t.agoTime(Math.floor(hr / 24), 'd');
  }

  function refreshRelativeTimeElements(rootEl = null, nowMs = Date.now()) {
    if (typeof document === 'undefined' || document.hidden) return 0;
    const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const targets = [];
    if (rootEl) {
      targets.push(rootEl);
    } else if (typeof document.getElementById === 'function') {
      const threadOpen = Boolean(
        (typeof openThreadId !== 'undefined' && openThreadId) ||
          (typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId),
      );
      if (
        threadOpen &&
        typeof elThreadScreen !== 'undefined' &&
        elThreadScreen &&
        !elThreadScreen.hidden
      ) {
        const streamEl =
          (typeof elChatStream !== 'undefined' && elChatStream) ||
          document.getElementById('chat-stream');
        if (streamEl) targets.push(streamEl);
      } else if (
        typeof elBoardScreen === 'undefined' ||
        !elBoardScreen ||
        !elBoardScreen.hidden
      ) {
        const tab = typeof currentTab !== 'undefined' ? currentTab : 'threads';
        if (tab === 'threads') {
          const cardsEl = document.getElementById('threads-cards');
          if (cardsEl) targets.push(cardsEl);
          if (typeof externalCodexExpanded !== 'undefined' && externalCodexExpanded) {
            const extSec =
              (typeof elExternalCodexSection !== 'undefined' && elExternalCodexSection) ||
              document.getElementById('external-codex-section');
            if (extSec && !extSec.hidden) targets.push(extSec);
          }
        } else if (tab === 'archived') {
          const archEl = document.getElementById('archived-list');
          if (archEl) targets.push(archEl);
        }
      }
    }
    let updatedCount = 0;
    for (const container of targets) {
      if (!container || typeof container.querySelectorAll !== 'function') continue;
      const nodes = container.querySelectorAll('[data-rel-ts]') || [];
      for (const el of nodes) {
        if (!el) continue;
        if (
          typeof threadsSectionCollapsed !== 'undefined' &&
          threadsSectionCollapsed &&
          el.closest?.('#o2-threads-list')
        ) {
          continue;
        }
        const ts =
          (typeof el.getAttribute === 'function' ? el.getAttribute('data-rel-ts') : '') ||
          el.dataset?.relTs ||
          '';
        if (!ts) continue;
        const fmt =
          (typeof el.getAttribute === 'function' ? el.getAttribute('data-rel-fmt') : '') ||
          el.dataset?.relFmt ||
          'short';
        const nextText = fmt === 'ago' ? relTimeAgo(ts, safeNow) : relTime(ts, safeNow);
        if (nextText && el.textContent !== nextText) {
          el.textContent = nextText;
          updatedCount += 1;
        }
      }
    }
    if (typeof lastRelTimeRefreshAt !== 'undefined') {
      lastRelTimeRefreshAt = safeNow;
    }
    return updatedCount;
  }

  function formatWatchdogPatrolTime(isoStr, t = L(), nowMs = Date.now()) {
    const loc = t || L();
    if (!isoStr) return loc.wdNeverPatrolled || '';
    const ts = Date.parse(isoStr);
    if (!Number.isFinite(ts)) return loc.wdNeverPatrolled || '';
    const d = new Date(ts);
    const pad2 = (n) => String(n).padStart(2, '0');
    const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
    const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
    const fmtAgo = (val, unit) =>
      typeof loc.agoTime === 'function' ? loc.agoTime(val, unit) : `${val}${unit} ago`;
    let ago = '';
    if (sec < 60) {
      ago = fmtAgo(sec, 's');
    } else {
      const min = Math.floor(sec / 60);
      if (min < 60) {
        ago = fmtAgo(min, 'm');
      } else {
        const hr = Math.floor(min / 60);
        ago = hr < 24 ? fmtAgo(hr, 'h') : fmtAgo(Math.floor(hr / 24), 'd');
      }
    }
    return typeof loc.wdPatrolClockAgo === 'function'
      ? loc.wdPatrolClockAgo(clock, ago)
      : `${clock} (${ago})`;
  }

  function fmtWorkedDuration(sec) {
    const s = Math.max(1, Math.round(Number(sec) || 1));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return L().fmtDuration(m, rem);
  }

  function formatModelDisplay(input) {
    const rawInput =
      input && typeof input === 'object'
        ? String(input.modelDisplayName || input.resolvedModel || input.model || '').trim()
        : String(input || '').trim();
    const raw = rawInput.includes('\u00b7')
      ? rawInput
          .replace(/^\s*\u00b7+\s*|\s*\u00b7+\s*$/g, ' ')
          .replace(/\s*\u00b7+\s*/g, ' - ')
          .replace(/\s{2,}/g, ' ')
          .trim()
      : rawInput;
    if (!raw) return 'Gemini Pro';

    const lower = raw.toLowerCase();
    const tierLabels = {
      pro: 'Gemini Pro',
      'gemini pro': 'Gemini Pro',
      'gemini-pro': 'Gemini Pro',
      auto: 'Gemini Pro',
      inherit: 'Follow Coordinator (inherit)',
      flash: 'Gemini Flash',
      'gemini flash': 'Gemini Flash',
      'gemini-flash': 'Gemini Flash',
      flash_lite: 'Gemini Flash Lite',
      'flash-lite': 'Gemini Flash Lite',
      lite: 'Gemini Flash Lite',
      'gemini flash lite': 'Gemini Flash Lite',
      'gemini-flash-lite': 'Gemini Flash Lite',
    };
    if (tierLabels[lower]) return tierLabels[lower];
    if (/^MODEL_PLACEHOLDER_/i.test(raw)) return raw;

    if (!/^MODEL_[A-Z0-9_]+$/i.test(raw) && (/\s/.test(raw) || /[A-Z]/.test(raw) || /[/:]/.test(raw))) {
      return raw;
    }

    let slug = raw.replace(/^MODEL_(?:GOOGLE_|ANTHROPIC_|OPENAI_)?/i, '');
    slug = slug.replace(/-tiered-/gi, '-').replace(/[-_](?:tiered|disabled)$/gi, '');

    const tokens = slug.split(/[-_]+/).filter(Boolean);
    if (!tokens.length) return 'Gemini Pro';

    const effortLabels = {
      xhigh: 'XHigh',
      high: 'High',
      medium: 'Medium',
      low: 'Low',
      thinking: 'Thinking',
    };
    let effortSuffix = '';
    const lastTok = tokens[tokens.length - 1].toLowerCase();
    if (tokens.length > 1 && effortLabels[lastTok]) {
      effortSuffix = effortLabels[lastTok];
      tokens.pop();
    }

    const words = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      const tokLow = tok.toLowerCase();
      if (/^\d{1,2}$/.test(tok) && i + 1 < tokens.length && /^\d{1,2}$/.test(tokens[i + 1])) {
        words.push(`${tok}.${tokens[i + 1]}`);
        i++;
        continue;
      }
      if (tokLow === 'gpt' && i + 1 < tokens.length && tokens[i + 1].toLowerCase() === 'oss') {
        words.push('GPT-OSS');
        i++;
        continue;
      }
      if (tokLow === 'gpt') words.push('GPT');
      else if (tokLow === 'oss') words.push('OSS');
      else if (tokLow === 'xhigh') words.push('XHigh');
      else if (/^\d+[bkmt]$/i.test(tok)) words.push(tok.toUpperCase());
      else if (/^\d+(?:\.\d+)*$/.test(tok)) words.push(tok);
      else words.push(tok[0].toUpperCase() + tok.slice(1).toLowerCase());
    }

    const baseName = words.join(' ').trim();
    if (!baseName) return 'Gemini Pro';
    return effortSuffix ? `${baseName} (${effortSuffix})` : baseName;
  }

  function sanitizeModelDisplayText(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return '';
    if (!s.includes('\u00b7')) return s;
    return s
      .replace(/^\s*\u00b7+\s*|\s*\u00b7+\s*$/g, ' ')
      .replace(/\s*\u00b7+\s*/g, ' - ')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  function normalizeComparableTokens(str) {
    return String(str || '')
      .toLowerCase()
      .replace(/(?:^|[^a-z0-9])extra[\s_-]*high(?=$|[^a-z0-9])/g, ' xhigh ')
      .replace(/(?:^|[^a-z0-9])x[\s_-]+high(?=$|[^a-z0-9])/g, ' xhigh ')
      .replace(/\(thinking\)|[-_]thinking\b/g, ' ')
      .replace(/\btiered\b|\bdisabled\b/g, ' ')
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
  }

  function hasThinkingVariantMarker(str) {
    return /\(\s*thinking\s*\)|(?:^|[^a-z0-9])thinking(?=$|[^a-z0-9])/i.test(String(str || ''));
  }

  function isSameModelFamily(displayName, slug) {
    const a = normalizeComparableTokens(displayName);
    const b = normalizeComparableTokens(slug);
    if (!a.length || a.length !== b.length) return false;
    return a.every((tok, idx) => tok === b[idx]);
  }

  function isSameModelVariant(a, b) {
    if (!isSameModelFamily(a, b)) return false;
    return hasThinkingVariantMarker(a) === hasThinkingVariantMarker(b);
  }

  const TIER_SORT_RANK = {
    minimal: 10,
    low: 20,
    standard: 25,
    default: 25,
    none: 25,
    medium: 30,
    high: 40,
    xhigh: 50,
    'extra high': 50,
    max: 60,
    thinking: 70,
  };

  function canonicalizeTierAliasKey(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (s === 'pro' || s === 'gemini pro' || s === 'gemini-pro') return 'pro';
    if (s === 'flash' || s === 'gemini flash' || s === 'gemini-flash') return 'flash';
    if (
      s === 'flash_lite' ||
      s === 'flash-lite' ||
      s === 'lite' ||
      s === 'gemini flash lite' ||
      s === 'gemini-flash-lite'
    ) {
      return 'flash_lite';
    }
    return '';
  }

  function buildModelFamilyGroups(catalogModels = [], options = {}) {
    const {
      includeFollowGlobal = false,
      followGlobalLabel = 'Follow Global Default',
      followGlobalTierLabel = '—',
      includeInherit = true,
      inheritLabel = 'Follow Coordinator (inherit)',
      inheritTierLabel = '—',
      defaultTierLabel = 'Default',
      standardTierLabel = 'Standard',
    } = options || {};

    const groups = [];
    const cleanFollowGlobalLabel = sanitizeModelDisplayText(followGlobalLabel);
    const cleanInheritLabel = sanitizeModelDisplayText(inheritLabel);

    if (includeFollowGlobal) {
      groups.push({
        key: '__follow_global__',
        label: cleanFollowGlobalLabel,
        kind: 'follow_global',
        hasTiers: false,
        defaultValue: '',
        tiers: [
          {
            value: '',
            label: followGlobalTierLabel,
            rawLabel: cleanFollowGlobalLabel,
            modelId: '',
            modelEnum: '',
            modelAlias: '',
            isDefault: false,
          },
        ],
      });
    }

    if (includeInherit) {
      groups.push({
        key: '__inherit__',
        label: cleanInheritLabel,
        kind: 'inherit',
        hasTiers: false,
        defaultValue: 'inherit',
        tiers: [
          {
            value: 'inherit',
            label: inheritTierLabel,
            rawLabel: cleanInheritLabel,
            modelId: '',
            modelEnum: '',
            modelAlias: '',
            isDefault: false,
          },
        ],
      });
    }

    const buckets = [];
    const bucketByKey = new Map();

    for (const m of Array.isArray(catalogModels) ? catalogModels : []) {
      if (!m || typeof m !== 'object') continue;
      const val = String(m.id || m.modelId || m.modelEnum || m.modelAlias || '').trim();
      if (!val) continue;
      const rawLabel = sanitizeModelDisplayText(m.label || formatModelDisplay(val));
      const parenMatch = rawLabel.match(/^(.+?)\s*\(([^()]+)\)\s*$/);
      const famName = sanitizeModelDisplayText(m.familyName || '');

      let baseName = '';
      let tierCandidate = '';
      if (famName) {
        baseName = famName;
        if (parenMatch && parenMatch[1].trim().toLowerCase() === famName.toLowerCase()) {
          tierCandidate = parenMatch[2].trim();
        } else if (m.thinkingLevel) {
          tierCandidate = sanitizeModelDisplayText(m.thinkingLevel);
        } else if (parenMatch) {
          tierCandidate = parenMatch[2].trim();
        }
      } else if (parenMatch) {
        baseName = parenMatch[1].trim();
        tierCandidate = parenMatch[2].trim();
      } else {
        baseName = rawLabel;
        tierCandidate = '';
      }

      const bucketKey = `family:${baseName.toLowerCase()}`;
      let bucket = bucketByKey.get(bucketKey);
      if (!bucket) {
        bucket = {
          key: bucketKey,
          baseName,
          items: [],
        };
        bucketByKey.set(bucketKey, bucket);
        buckets.push(bucket);
      }
      bucket.items.push({
        value: val,
        tierCandidate,
        rawLabel,
        modelId: String(m.modelId || '').trim(),
        modelEnum: String(m.modelEnum || '').trim(),
        modelAlias: String(m.modelAlias || '').trim(),
        isDefault: Boolean(m.isDefault),
        tagTitle: sanitizeModelDisplayText(m.tagTitle || ''),
        tagDescription: sanitizeModelDisplayText(m.tagDescription || ''),
        description: sanitizeModelDisplayText(m.description || ''),
        quotaInfo: m.quotaInfo && typeof m.quotaInfo === 'object' ? m.quotaInfo : null,
        idx: bucket.items.length,
      });
    }

    for (const bucket of buckets) {
      if (bucket.items.length === 1) {
        const only = bucket.items[0];
        groups.push({
          key: bucket.key,
          label: only.rawLabel,
          kind: 'family',
          hasTiers: false,
          defaultValue: only.value,
          tiers: [
            {
              value: only.value,
              label: defaultTierLabel,
              rawLabel: only.rawLabel,
              modelId: only.modelId,
              modelEnum: only.modelEnum,
              modelAlias: only.modelAlias,
              isDefault: only.isDefault,
              tagTitle: only.tagTitle,
              tagDescription: only.tagDescription,
              description: only.description,
              quotaInfo: only.quotaInfo,
            },
          ],
        });
        continue;
      }

      const sorted = [...bucket.items].sort((a, b) => {
        const ak = (a.tierCandidate || 'standard').toLowerCase();
        const bk = (b.tierCandidate || 'standard').toLowerCase();
        const ar = TIER_SORT_RANK[ak] ?? 100 + a.idx;
        const br = TIER_SORT_RANK[bk] ?? 100 + b.idx;
        return ar !== br ? ar - br : a.idx - b.idx;
      });
      const tiers = sorted.map((it) => ({
        value: it.value,
        label: it.tierCandidate || standardTierLabel,
        rawLabel: it.rawLabel,
        modelId: it.modelId,
        modelEnum: it.modelEnum,
        modelAlias: it.modelAlias,
        isDefault: it.isDefault,
        tagTitle: it.tagTitle,
        tagDescription: it.tagDescription,
        description: it.description,
        quotaInfo: it.quotaInfo,
      }));
      const defaultValue =
        tiers.find((t) => t.isDefault)?.value ||
        tiers.find((t) => /^high$/i.test(t.label))?.value ||
        tiers.find((t) => /^medium$/i.test(t.label))?.value ||
        tiers[0].value;
      groups.push({
        key: bucket.key,
        label: bucket.baseName,
        kind: 'family',
        hasTiers: true,
        defaultValue,
        tiers,
      });
    }

    return groups;
  }

  function pickPreferredTierForLegacyAlias(group, matchedTier = null) {
    const tiers = Array.isArray(group?.tiers) ? group.tiers : [];
    return (
      tiers.find((t) => t.isDefault) ||
      tiers.find((t) => t.value === group?.defaultValue) ||
      matchedTier ||
      tiers[0] ||
      null
    );
  }

  function findConcreteModelForLegacyAlias(tierKey, familyGroups = []) {
    const list = Array.isArray(familyGroups) ? familyGroups : [];
    if (!list.length) return null;

    const pickMatch = (predicate) => {
      for (const g of list) {
        for (const t of g.tiers || []) {
          const text = `${g.label || ''} ${t.rawLabel || ''} ${t.modelId || ''} ${t.value || ''}`.toLowerCase();
          if (predicate(g, t, text)) {
            const tier = pickPreferredTierForLegacyAlias(g, t);
            if (tier) return { group: g, tier };
          }
        }
      }
      return null;
    };

    if (tierKey === 'flash_lite') {
      const lite = pickMatch((_g, _t, text) => /\bflash[-_\s]*lite\b|\blite\b/.test(text));
      if (lite) return lite;
    }
    if (tierKey === 'flash_lite' || tierKey === 'flash') {
      const flash = pickMatch(
        (_g, _t, text) => /\bflash\b/.test(text) && !/\b(?:flash[-_\s]*lite|lite)\b/.test(text),
      );
      if (flash) return flash;
    }

    const catalogDefault = pickMatch((_g, t) => Boolean(t.isDefault));
    if (catalogDefault) return catalogDefault;
    const geminiConcrete = pickMatch(
      (g, _t, text) => /\bgemini\b/.test(String(g.label || text).toLowerCase()) && !/\b(?:flash|lite)\b/.test(text),
    );
    if (geminiConcrete) return geminiConcrete;
    const namedPro = pickMatch((_g, _t, text) => /\bpro\b/.test(text));
    if (namedPro) return namedPro;

    const firstGroup = list[0];
    const firstTier = pickPreferredTierForLegacyAlias(firstGroup, firstGroup?.tiers?.[0] || null);
    return firstGroup && firstTier ? { group: firstGroup, tier: firstTier } : null;
  }

  function resolveModelFamilySelection(rawValue, groups = [], options = {}) {
    const { savedLabels = {}, defaultTierLabel = 'Default', fallbackValue = 'inherit' } = options || {};
    const list = Array.isArray(groups) ? groups : [];
    const raw = String(rawValue || '').trim();
    const cleanRaw = sanitizeModelDisplayText(raw);
    const low = cleanRaw.toLowerCase();

    if (!raw || low === 'default' || low === 'auto') {
      const followGlobalGroup = list.find((g) => g.kind === 'follow_global');
      if (followGlobalGroup) {
        return {
          groups: list,
          groupKey: followGlobalGroup.key,
          value: '',
          group: followGlobalGroup,
          tier: followGlobalGroup.tiers[0] || null,
          isFallback: false,
        };
      }
      if (fallbackValue && fallbackValue !== raw) {
        return resolveModelFamilySelection(fallbackValue, list, options);
      }
    }

    if (low === 'inherit') {
      const inheritGroup = list.find((g) => g.kind === 'inherit');
      if (inheritGroup) {
        return {
          groups: list,
          groupKey: inheritGroup.key,
          value: 'inherit',
          group: inheritGroup,
          tier: inheritGroup.tiers[0] || null,
          isFallback: false,
        };
      }
    }

    const familyGroups = list.filter((g) => g.kind === 'family');
    const tierKey = canonicalizeTierAliasKey(raw);
    if (tierKey) {
      const concreteMatch = findConcreteModelForLegacyAlias(tierKey, familyGroups);
      if (concreteMatch) {
        return {
          groups: list,
          groupKey: concreteMatch.group.key,
          value: concreteMatch.tier.value,
          group: concreteMatch.group,
          tier: concreteMatch.tier,
          isFallback: false,
        };
      }
      if (fallbackValue === '') {
        const followGlobalGroup = list.find((g) => g.kind === 'follow_global');
        if (followGlobalGroup) {
          return {
            groups: list,
            groupKey: followGlobalGroup.key,
            value: '',
            group: followGlobalGroup,
            tier: followGlobalGroup.tiers[0] || null,
            isFallback: true,
          };
        }
      }
      const inheritGroup = list.find((g) => g.kind === 'inherit');
      if (inheritGroup) {
        return {
          groups: list,
          groupKey: inheritGroup.key,
          value: 'inherit',
          group: inheritGroup,
          tier: inheritGroup.tiers[0] || null,
          isFallback: true,
        };
      }
      const firstGroup = list[0] || null;
      const firstTier = firstGroup?.tiers?.[0] || null;
      return {
        groups: list,
        groupKey: firstGroup?.key || '',
        value: firstGroup?.defaultValue ?? firstTier?.value ?? '',
        group: firstGroup,
        tier: firstTier,
        isFallback: true,
      };
    }

    if (raw) {
      for (const g of familyGroups) {
        for (const t of g.tiers || []) {
          if (
            t.value === raw ||
            (t.modelId && t.modelId === raw) ||
            (t.modelEnum && t.modelEnum === raw) ||
            (t.modelAlias && t.modelAlias === raw) ||
            (t.rawLabel && (t.rawLabel === raw || t.rawLabel === cleanRaw))
          ) {
            return { groups: list, groupKey: g.key, value: t.value, group: g, tier: t, isFallback: false };
          }
        }
      }

      const untiered = low.replace(/-tiered-/g, '-');
      for (const g of familyGroups) {
        for (const t of g.tiers || []) {
          const valLow = String(t.value || '').toLowerCase();
          const idLow = String(t.modelId || '').toLowerCase();
          const lblLow = String(t.rawLabel || '').toLowerCase();
          if (
            valLow === low ||
            idLow === low ||
            (idLow && idLow.replace(/-tiered-/g, '-') === untiered) ||
            (valLow && valLow.replace(/-tiered-/g, '-') === untiered) ||
            lblLow === low
          ) {
            return { groups: list, groupKey: g.key, value: t.value, group: g, tier: t, isFallback: false };
          }
        }
      }

      if (!/^MODEL_PLACEHOLDER_/i.test(raw)) {
        const variantMatches = [];
        for (const g of familyGroups) {
          for (const t of g.tiers || []) {
            if (
              isSameModelVariant(raw, t.modelId || t.value || t.rawLabel) ||
              (t.rawLabel && isSameModelVariant(raw, t.rawLabel))
            ) {
              variantMatches.push({ group: g, tier: t });
            }
          }
        }
        if (variantMatches.length === 1) {
          const { group: g, tier: t } = variantMatches[0];
          return { groups: list, groupKey: g.key, value: t.value, group: g, tier: t, isFallback: false };
        }
      }
    }

    if (raw) {
      const customLabel = sanitizeModelDisplayText(
        (savedLabels && savedLabels[raw]) ||
          (/^MODEL_PLACEHOLDER_/i.test(raw) ? raw : formatModelDisplay(raw)),
      );
      const customGroup = {
        key: `custom:${raw}`,
        label: customLabel,
        kind: 'family',
        hasTiers: false,
        defaultValue: raw,
        tiers: [
          {
            value: raw,
            label: defaultTierLabel,
            rawLabel: customLabel,
            modelId: /^MODEL_/i.test(raw) ? '' : raw,
            modelEnum: /^MODEL_(?!ALIAS_)/i.test(raw) ? raw : '',
            modelAlias: '',
            isDefault: false,
          },
        ],
      };
      return {
        groups: [...list, customGroup],
        groupKey: customGroup.key,
        value: raw,
        group: customGroup,
        tier: customGroup.tiers[0],
        isFallback: true,
      };
    }

    const firstGroup = list[0] || null;
    const firstTier = firstGroup?.tiers?.[0] || null;
    return {
      groups: list,
      groupKey: firstGroup?.key || '',
      value: firstGroup?.defaultValue ?? firstTier?.value ?? '',
      group: firstGroup,
      tier: firstTier,
      isFallback: true,
    };
  }

  function buildComposerModelMenuData(catalogModels = [], activeMatch = null, options = {}) {
    const {
      defaultTierLabel = 'Default',
      standardTierLabel = 'Standard',
      liveMatch = null,
      hasPending = false,
    } = options || {};

    const groups = buildModelFamilyGroups(catalogModels, {
      includeFollowGlobal: false,
      includeInherit: false,
      defaultTierLabel,
      standardTierLabel,
    });

    const isMatchTarget = (matcher, tier) => {
      if (!matcher || !tier) return false;
      if (typeof matcher === 'function') return Boolean(matcher(tier));
      if (matcher.modelEnum && tier.modelEnum && matcher.modelEnum === tier.modelEnum) {
        return true;
      }
      if (matcher.id && tier.value === matcher.id) return true;
      if (matcher.modelId && tier.modelId && tier.modelId === matcher.modelId) return true;
      return Boolean(matcher.label && tier.rawLabel === matcher.label);
    };

    return groups.map((g) => {
      const tiers = (g.tiers || []).map((tier) => {
        const active = isMatchTarget(activeMatch, tier);
        const isPending = Boolean(hasPending && active);
        const isCurrent = Boolean(hasPending && !active && isMatchTarget(liveMatch, tier));
        return {
          ...tier,
          active,
          isPending,
          isCurrent,
        };
      });
      const activeTier = tiers.find((x) => x.active) || null;
      const currentTier = hasPending ? tiers.find((x) => x.isCurrent) || null : null;
      const defaultTier =
        tiers.find((x) => x.value === g.defaultValue) ||
        tiers.find((x) => x.isDefault) ||
        tiers[0] ||
        null;
      const repTier = activeTier || currentTier || defaultTier;
      const firstTagged = tiers.find((x) => x.tagTitle) || null;
      const firstQuota = tiers.find(
        (x) => x.quotaInfo && typeof x.quotaInfo.remainingFraction === 'number',
      );
      const tagTitle = repTier?.tagTitle || firstTagged?.tagTitle || '';
      const quotaInfo = repTier?.quotaInfo || firstQuota?.quotaInfo || null;
      const tipParts = [
        g.label,
        repTier?.tagDescription || repTier?.description || '',
      ].filter(Boolean);

      return {
        key: g.key,
        label: g.label,
        hasTiers: Boolean(g.hasTiers && tiers.length > 1),
        active: Boolean(activeTier),
        isPending: Boolean(hasPending && activeTier),
        hasCurrent: Boolean(hasPending && currentTier),
        activeEffortLabel: g.hasTiers ? (activeTier || currentTier || defaultTier)?.label || '' : '',
        defaultValue: g.defaultValue,
        singleModelKey: !g.hasTiers ? tiers[0]?.value || '' : '',
        tagTitle,
        hasDefaultBadge: !tagTitle && tiers.some((x) => x.isDefault),
        quotaInfo,
        title: tipParts.join(' — '),
        tiers,
      };
    });
  }

  function normalizeActivityText(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (s === '正在思考…' || s === 'Thinking...' || s === 'Thinking…') {
      return L().thinkingLive;
    }
    return s;
  }

  function localizeActiveTraceHeader(raw) {
    const norm = normalizeActivityText(raw);
    if (!norm) return '';
    if (norm.startsWith('Running ')) {
      const rest = norm.slice(8).trim();
      const deduped = rest.replace(/^(?:running|run)\s+/i, '').trim() || rest;
      const normalizedRest = deduped === rest ? rest : lowerFirst(deduped);
      if (curLocale !== 'en') {
        return `${L().traceVerb.runningCmd} ${normalizedRest}`;
      }
      return `Running ${normalizedRest}`;
    }
    return norm;
  }

  function formatToolLabel(cat, target) {
    const cleanTarget = normalizeActivityText(target);
    const verb = L().toolVerb[cat] || '';
    return verb ? `${verb} ${cleanTarget}` : cleanTarget;
  }

  function cleanGoalSnippet(th) {
    const raw = String(th.taskSnippet ?? th.taskPrompt ?? '').trim();
    if (raw) {
      const cleaned = raw
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/^\s*>\s?/gm, '')
        .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/[*_`~]+/g, '')
        .replace(/\r?\n+/g, ' ')
        .replace(/^(?:任务目标|任務目標|Task\s+Objective|Objective|Goal)\s*[:：\-—]?\s*/i, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
      if (cleaned) {
        return cleaned.length > 92 ? `${cleaned.slice(0, 91)}…` : cleaned;
      }
    }
    return th.branch || '';
  }

  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    if (label) flashToast(label);
  }

  function popoutToMainCanvas(targetConvId) {
    if (!targetConvId) return;
    const coordConvId = lastSnap?.coordinator?.conversationId || '';
    const liveHostId = getLiveHostConvId();
    // Only use manualPopoutConvId fallback when host doesn't expose a live conversationId
    manualPopoutConvId =
      !liveHostId && targetConvId && targetConvId !== coordConvId ? targetConvId : '';
    if (window.sidecar?.ui?.toggleConversation) {
      window.sidecar.ui.toggleConversation(targetConvId);
    } else if (window.parent && window.parent !== window) {
      window.parent.postMessage(
        { type: 'toggle-conversation', payload: { conversationId: targetConvId } },
        '*',
      );
    }
    lastBoardKey = '';
    if (lastSnap) {
      renderBoard(lastSnap);
    } else {
      updateCoordinatorControls();
    }
  }

  function popoutThreadToMain(threadId) {
    if (!threadId) return;
    const th =
      cachedThreads.find((x) => x.threadId === threadId) ||
      (typeof cachedArchivedThreads !== 'undefined'
        ? cachedArchivedThreads.find((x) => x.threadId === threadId)
        : null);
    if (!th) return;
    if (th.bucket === 'waiting') {
      optimisticallyMarkThreadIdle(threadId);
      postApi(
        '/api/thread_mark_read',
        '/api/thread_mark_read_get',
        buildScopePayload({ threadId }),
      ).catch(() => {});
    }
    if (!canOpenThreadInMain(th)) {
      openThreadDrawer(threadId);
      return;
    }
    if (th.conversationId) {
      popoutToMainCanvas(th.conversationId);
    } else {
      openThreadDrawer(threadId);
    }
  }

  function jumpToCoordinator() {
    const coordConvId = lastSnap?.coordinator?.conversationId || '';
    if (!coordConvId) return;
    manualPopoutConvId = '';
    popoutToMainCanvas(coordConvId);
    flashToast(L().switchedCoordToast);
  }

  function createApiError(
    message,
    { code = '', status = 0, url = '', bodySnippet = '', isBackendMismatch = false } = {},
  ) {
    const err = new Error(message);
    err.code = code;
    err.status = status;
    err.url = url;
    err.bodySnippet = bodySnippet;
    err.isBackendMismatch = Boolean(isBackendMismatch);
    return err;
  }

  async function safeReadJson(res, { url = '', allowEmptyBody = false } = {}) {
    const t = L();
    const status = Number(res?.status) || 0;
    const ok = Boolean(res?.ok);
    const contentType = String(res?.headers?.get?.('content-type') || '').toLowerCase();
    let rawText = '';
    if (typeof res?.text === 'function') {
      rawText = await res.text();
    } else if (typeof res?.json === 'function') {
      rawText = JSON.stringify(await res.json());
    }
    const trimmed = String(rawText || '').trim();
    const looksNotFound = status === 404 || /^not found$/i.test(trimmed);
    const looksJsonContentType = /\bjson\b/i.test(contentType);
    const looksJsonBody = trimmed.startsWith('{') || trimmed.startsWith('[');

    if (!ok) {
      if (looksNotFound) {
        throw createApiError(t.sidecarMismatchErr, {
          code: 'sidecar_route_not_found',
          status: status || 404,
          url,
          bodySnippet: trimmed.slice(0, 120),
          isBackendMismatch: true,
        });
      }
      if (looksJsonBody) {
        try {
          const parsedErr = JSON.parse(trimmed);
          const serverMsg = String(parsedErr?.error || parsedErr?.message || '').trim();
          if (serverMsg) {
            throw createApiError(serverMsg, {
              code: 'http_error',
              status,
              url,
              bodySnippet: trimmed.slice(0, 120),
            });
          }
        } catch (inner) {
          if (inner?.code === 'http_error') throw inner;
        }
      }
      throw createApiError(t.apiHttpErr(status || 500), {
        code: 'http_error',
        status,
        url,
        bodySnippet: trimmed.slice(0, 120),
      });
    }

    if (!trimmed) {
      if (allowEmptyBody) return {};
      throw createApiError(t.apiInvalidJsonErr, {
        code: 'invalid_json',
        status,
        url,
        bodySnippet: '',
        isBackendMismatch: false,
      });
    }

    if (contentType && !looksJsonContentType && !looksJsonBody) {
      throw createApiError(looksNotFound ? t.sidecarMismatchErr : t.apiInvalidJsonErr, {
        code: 'invalid_content_type',
        status,
        url,
        bodySnippet: trimmed.slice(0, 120),
        isBackendMismatch: looksNotFound,
      });
    }

    try {
      return JSON.parse(trimmed);
    } catch {
      throw createApiError(looksNotFound ? t.sidecarMismatchErr : t.apiInvalidJsonErr, {
        code: 'invalid_json',
        status,
        url,
        bodySnippet: trimmed.slice(0, 120),
        isBackendMismatch: looksNotFound,
      });
    }
  }

  function isSignalCloneError(err) {
    if (!err) return false;
    if (err.name === 'DataCloneError') return true;
    const msg = String(err.message || '');
    return /DataCloneError|could not be cloned|structured clone|AbortSignal/i.test(msg);
  }

  async function invokeFetch(url, options = {}, controller = null) {
    const isNativeFetch = typeof fetch === 'function' && doFetch === fetch;
    const shouldAttachSignal = Boolean(
      controller && (isNativeFetch || sidecarFetchSupportsSignal !== false),
    );
    if (!shouldAttachSignal) {
      return await doFetch(url, options);
    }
    try {
      const res = await doFetch(url, {
        ...options,
        signal: controller.signal,
      });
      if (!isNativeFetch) sidecarFetchSupportsSignal = true;
      return res;
    } catch (err) {
      if (!isNativeFetch && isSignalCloneError(err)) {
        sidecarFetchSupportsSignal = false;
        return await doFetch(url, options);
      }
      throw err;
    }
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = API_READ_TIMEOUT_MS) {
    const rawTimeout = Number(timeoutMs);
    const hasTimeout = Number.isFinite(rawTimeout) && rawTimeout > 0;
    if (!hasTimeout) {
      return invokeFetch(url, options, null);
    }
    const ms = Math.max(50, rawTimeout);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    let timedOut = false;
    const fetchPromise = invokeFetch(url, options, controller);
    fetchPromise.catch(() => {});
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        if (controller) {
          try {
            controller.abort();
          } catch {
            // Ignore abort errors
          }
        }
        reject(
          createApiError(L().apiTimeoutErr(Math.max(1, Math.round(ms / 1000))), {
            code: 'timeout',
            url,
          }),
        );
      }, ms);
    });
    try {
      return await Promise.race([fetchPromise, timeoutPromise]);
    } catch (err) {
      if (timedOut || err?.name === 'AbortError' || err?.code === 'timeout') {
        throw createApiError(L().apiTimeoutErr(Math.max(1, Math.round(ms / 1000))), {
          code: 'timeout',
          url,
        });
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function fetchJsonWithTimeout(
    url,
    options = {},
    {
      timeoutMs = API_READ_TIMEOUT_MS,
      allowEmptyBody = false,
      returnRawOnStatus = [],
      signal = null,
    } = {},
  ) {
    const rawTimeout = Number(timeoutMs);
    const hasTimeout = Number.isFinite(rawTimeout) && rawTimeout > 0;
    const ms = hasTimeout ? Math.max(50, rawTimeout) : 0;
    const extSignal = signal || options?.signal || null;
    if (extSignal?.aborted) {
      const abortErr = createApiError('Request aborted', { code: 'aborted', url });
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    const controller =
      (hasTimeout || extSignal) && typeof AbortController === 'function'
        ? new AbortController()
        : null;
    const statusSet = Array.isArray(returnRawOnStatus) && returnRawOnStatus.length
      ? new Set(returnRawOnStatus)
      : null;

    let timer = null;
    let timedOut = false;
    let externalAborted = false;
    let onExternalAbort = null;
    let rejectExternalAbort = null;

    const externalAbortPromise = extSignal
      ? new Promise((_, reject) => {
          rejectExternalAbort = reject;
          onExternalAbort = () => {
            externalAborted = true;
            if (controller) {
              try {
                controller.abort();
              } catch {
                // Ignore abort errors
              }
            }
            const abortErr = createApiError('Request aborted', { code: 'aborted', url });
            abortErr.name = 'AbortError';
            reject(abortErr);
          };
          if (typeof extSignal.addEventListener === 'function') {
            extSignal.addEventListener('abort', onExternalAbort, { once: true });
          }
        })
      : null;

    const cleanupExternalAbort = () => {
      if (extSignal && onExternalAbort && typeof extSignal.removeEventListener === 'function') {
        try {
          extSignal.removeEventListener('abort', onExternalAbort);
        } catch {
          // Ignore listener cleanup errors
        }
      }
      rejectExternalAbort = null;
    };

    const workPromise = (async () => {
      const res = await invokeFetch(url, options, controller);
      if (statusSet && statusSet.has(Number(res?.status))) {
        return { fallbackToGet: true, status: Number(res.status), data: null };
      }
      const data = await safeReadJson(res, { url, allowEmptyBody });
      return { fallbackToGet: false, status: Number(res?.status) || 200, data };
    })();

    if (!hasTimeout && !externalAbortPromise) {
      return workPromise;
    }

    // Prevent unhandled rejection if workPromise settles after timeout/abort fires
    workPromise.catch(() => {});
    const racers = [workPromise];
    if (externalAbortPromise) {
      racers.push(externalAbortPromise);
    }
    if (hasTimeout) {
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          if (controller) {
            try {
              controller.abort();
            } catch {
              // Ignore abort errors
            }
          }
          reject(
            createApiError(L().apiTimeoutErr(Math.max(1, Math.round(ms / 1000))), {
              code: 'timeout',
              url,
            }),
          );
        }, ms);
      });
      racers.push(timeoutPromise);
    }

    try {
      return await Promise.race(racers);
    } catch (err) {
      if (externalAborted || err?.code === 'aborted') {
        const abortErr = createApiError('Request aborted', { code: 'aborted', url });
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      if (timedOut || err?.name === 'AbortError' || err?.code === 'timeout') {
        throw createApiError(L().apiTimeoutErr(Math.max(1, Math.round(ms / 1000))), {
          code: 'timeout',
          url,
        });
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      cleanupExternalAbort();
    }
  }

  function supportsDecisionCustomReply() {
    return typeof serverCapabilities !== 'undefined' && serverCapabilities.has('decision_custom_reply');
  }

  function supportsTopicMemory() {
    return typeof serverCapabilities !== 'undefined' && serverCapabilities.has('topic_memory');
  }

  function supportsLegacyTopicSplit() {
    return typeof serverCapabilities !== 'undefined' && serverCapabilities.has('legacy_topic_split');
  }

  function supportsWatchdogPatrol() {
    return typeof serverCapabilities !== 'undefined' && serverCapabilities.has('watchdog_patrol');
  }

  function supportsThreadCancel() {
    return typeof serverCapabilities !== 'undefined' && serverCapabilities.has('thread_cancel');
  }

  function supportsSlashCommands() {
    return typeof serverCapabilities !== 'undefined' && serverCapabilities.has('slash_commands');
  }

  function supportsVersionDriftDetails() {
    return typeof serverCapabilities !== 'undefined' && serverCapabilities.has('version_drift_details');
  }

  function isSameGitShaPrefix(a, b) {
    const sa = String(a || '').trim().toLowerCase();
    const sb = String(b || '').trim().toLowerCase();
    if (!sa || !sb) return true;
    return sa.startsWith(sb) || sb.startsWith(sa);
  }

  function readClientBootMeta() {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
      return null;
    }
    try {
      const meta = document.querySelector('meta[name="pt-client-boot"]');
      if (!meta || typeof meta.getAttribute !== 'function') return null;
      const raw = String(meta.getAttribute('content') || '').trim();
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      return {
        startedVersion: String(parsed.startedVersion || '').trim(),
        startedGitSha: String(parsed.startedGitSha || '').trim(),
        apiRevision: Number(parsed.apiRevision) || 0,
        bootToken: String(parsed.bootToken || '').trim(),
        fromMeta: true,
      };
    } catch {
      return null;
    }
  }

  let clientBootAnchor = readClientBootMeta();
  let lastServerInfoSnapshot = null;

  function buildBackendMismatchSignature(m) {
    if (!m) return '';
    const filesCount = Array.isArray(m.changedFiles) ? m.changedFiles.length : 0;
    const reasonPart =
      m.kind === 'stale_backend' || m.kind === 'stale_frontend' ? m.kind : m.reason || '';
    return `${m.kind || ''}|${m.startedVersion || ''}|${m.diskVersion || ''}|${reasonPart}|${m.diskFingerprint || ''}|${filesCount}|${m.appliedBranchTransition || ''}|${m.startedGitSha || ''}|${m.diskGitSha || ''}`;
  }

  function markStaleBackendMismatch(reason = 'route_not_found') {
    backendVersionMismatch = {
      kind: 'stale_backend',
      startedVersion: backendVersionMismatch?.startedVersion || '',
      diskVersion: backendVersionMismatch?.diskVersion || '',
      startedGitSha: backendVersionMismatch?.startedGitSha || '',
      diskGitSha: backendVersionMismatch?.diskGitSha || '',
      reason: String(reason || 'route_not_found'),
      changedFiles: Array.isArray(backendVersionMismatch?.changedFiles)
        ? backendVersionMismatch.changedFiles
        : [],
      driftSummary: String(backendVersionMismatch?.driftSummary || ''),
      diskFingerprint: String(backendVersionMismatch?.diskFingerprint || ''),
      appliedBranchTransition: String(backendVersionMismatch?.appliedBranchTransition || ''),
    };
    if (typeof syncSettingsUpdateDot === 'function') syncSettingsUpdateDot();
    if (typeof renderBoardDriftNotice === 'function') renderBoardDriftNotice();
  }

  function supportsCompactStatePayload() {
    return (
      typeof serverCapabilities !== 'undefined' &&
      serverCapabilities.has('compact_state_payload')
    );
  }

  function supportsBatchArchiveWorktrees() {
    return (
      typeof serverCapabilities !== 'undefined' &&
      serverCapabilities.has('batch_archive_worktrees')
    );
  }

  function supportsCodexEngine() {
    return typeof serverCapabilities !== 'undefined' && serverCapabilities.has('codex_engine');
  }

  function supportsExternalCodexSessions() {
    return (
      typeof serverCapabilities !== 'undefined' &&
      serverCapabilities.has('external_codex_sessions')
    );
  }

  function supportsExternalCodexArchive() {
    return (
      typeof serverCapabilities !== 'undefined' &&
      serverCapabilities.has('external_codex_archive')
    );
  }

  function supportsDualInstallGuard() {
    return (
      typeof serverCapabilities !== 'undefined' &&
      serverCapabilities.has('dual_install_guard')
    );
  }

  function supportsMigrationTransitionNotice() {
    return (
      typeof serverCapabilities !== 'undefined' &&
      serverCapabilities.has('migration_transition_notice')
    );
  }

  function supportsCreateAndRebindCoordinator() {
    return (
      typeof serverCapabilities !== 'undefined' &&
      serverCapabilities.has('create_and_rebind_coordinator')
    );
  }

  function isCodexThread(th) {
    return Boolean(
      th &&
        (String(th.engine || '').trim().toLowerCase() === 'codex' ||
          String(th.conversationId || '').startsWith('codex:')),
    );
  }

  function canOpenThreadInMain(th) {
    if (!th || !th.conversationId) return false;
    if (th.engineCapabilities && typeof th.engineCapabilities.openInMain === 'boolean') {
      return th.engineCapabilities.openInMain;
    }
    return !isCodexThread(th);
  }

  function inspectServerInfo(data, { fromState = false, expectServerInfo = false } = {}) {
    if (!data || typeof data !== 'object') return;
    const info = data.serverInfo && typeof data.serverInfo === 'object' ? data.serverInfo : null;
    const prevKey = buildBackendMismatchSignature(backendVersionMismatch);
    const prevAppliedVer =
      typeof pluginUpdateAppliedVersion !== 'undefined'
        ? String(pluginUpdateAppliedVersion || '')
        : '';
    const prevCustomCap = supportsDecisionCustomReply();
    const prevTopicCap = supportsTopicMemory();
    const prevLegacySplitCap = supportsLegacyTopicSplit();
    const prevWatchdogCap = supportsWatchdogPatrol();
    const prevCancelCap = supportsThreadCancel();
    const prevSlashCap = supportsSlashCommands();
    const prevCompactCap = supportsCompactStatePayload();
    const prevBatchArchiveCap = supportsBatchArchiveWorktrees();
    const prevCodexCap = supportsCodexEngine();
    const prevExtCodexCap = supportsExternalCodexSessions();
    const prevExtCodexArchiveCap =
      typeof supportsExternalCodexArchive === 'function' && supportsExternalCodexArchive();
    const prevDualGuardCap =
      typeof supportsDualInstallGuard === 'function' && supportsDualInstallGuard();
    const prevMigCap =
      typeof supportsMigrationTransitionNotice === 'function' &&
      supportsMigrationTransitionNotice();
    const prevInstallGuardSig = JSON.stringify(
      (typeof lastServerInfoSnapshot !== 'undefined' && lastServerInfoSnapshot?.installGuard) || null,
    );

    if (info) {
      lastServerInfoSnapshot = info;
      const caps = Array.isArray(info.capabilities) ? info.capabilities : [];
      serverCapabilities = new Set(caps.map((c) => String(c || '').trim()).filter(Boolean));
      const rev = Number(info.apiRevision) || 0;
      const missingCaps = REQUIRED_UPDATE_CAPABILITIES.some((c) => !caps.includes(c));
      const infoStartedVer = String(info.startedVersion || '').trim();
      const infoDiskVer = String(info.diskVersion || '').trim();
      const infoStartedSha = String(info.startedGitSha || '').trim();
      const infoBootToken = String(info.bootToken || '').trim();
      const diskShortSha = String(
        data.currentShortSha ||
          (typeof pluginUpdateState !== 'undefined' ? pluginUpdateState?.currentShortSha : '') ||
          '',
      ).trim();
      const diskCurrentVer = String(
        data.currentVersion ||
          (typeof pluginUpdateState !== 'undefined' ? pluginUpdateState?.currentVersion : '') ||
          '',
      ).trim();

      if (!clientBootAnchor) {
        clientBootAnchor = {
          startedVersion: infoStartedVer,
          startedGitSha: infoStartedSha,
          apiRevision: rev,
          bootToken: infoBootToken,
          fromMeta: false,
        };
      } else if (
        !clientBootAnchor.startedGitSha &&
        infoStartedSha &&
        (!clientBootAnchor.bootToken || !infoBootToken || clientBootAnchor.bootToken === infoBootToken)
      ) {
        // Same backend process finished its non-blocking git rev-parse after serving index.html
        clientBootAnchor.startedGitSha = infoStartedSha;
      }

      const infoFiles = Array.isArray(info.changedFiles)
        ? info.changedFiles
        : Array.isArray(info.driftedFiles)
          ? info.driftedFiles
          : [];
      const appliedBranchTransition =
        info.appliedUpdate?.previousBranch &&
        info.appliedUpdate?.currentBranch &&
        info.appliedUpdate.previousBranch !== info.appliedUpdate.currentBranch
          ? `${info.appliedUpdate.previousBranch} -> ${info.appliedUpdate.currentBranch}`
          : '';

      const anchorVersionChanged = Boolean(
        clientBootAnchor.startedVersion &&
          infoStartedVer &&
          infoStartedVer !== clientBootAnchor.startedVersion,
      );
      const anchorShaChanged = Boolean(
        clientBootAnchor.startedGitSha &&
          infoStartedSha &&
          !isSameGitShaPrefix(clientBootAnchor.startedGitSha, infoStartedSha),
      );
      const anchorDiskVersionChanged = Boolean(
        !info.versionDrifted &&
          clientBootAnchor.startedVersion &&
          infoDiskVer &&
          infoDiskVer !== clientBootAnchor.startedVersion,
      );
      const runtimeDiskShaMismatch = Boolean(
        !info.versionDrifted &&
          infoStartedSha &&
          diskShortSha &&
          !isSameGitShaPrefix(infoStartedSha, diskShortSha),
      );
      const bootDiskShaMismatch = Boolean(
        !info.versionDrifted &&
          clientBootAnchor.startedGitSha &&
          diskShortSha &&
          !isSameGitShaPrefix(clientBootAnchor.startedGitSha, diskShortSha),
      );
      const bootTokenChanged = Boolean(
        clientBootAnchor.bootToken &&
          infoBootToken &&
          infoBootToken !== clientBootAnchor.bootToken,
      );
      const frontendStaleReason =
        rev > EXPECTED_SERVER_API_REVISION
          ? 'newer_backend_api'
          : anchorVersionChanged || anchorShaChanged
            ? bootTokenChanged
              ? 'backend_restarted'
              : 'frontend_boot_mismatch'
            : anchorDiskVersionChanged
              ? 'disk_version_ahead'
              : runtimeDiskShaMismatch || bootDiskShaMismatch
                ? 'git_sha_mismatch'
                : '';

      if (rev < EXPECTED_SERVER_API_REVISION || missingCaps) {
        backendVersionMismatch = {
          kind: 'stale_backend',
          startedVersion: infoStartedVer,
          diskVersion: infoDiskVer,
          startedGitSha: infoStartedSha,
          diskGitSha: diskShortSha,
          reason: 'missing_capabilities',
          changedFiles: infoFiles.slice(0, 20),
          driftSummary: String(info.driftSummary || ''),
          diskFingerprint: String(info.diskFingerprint || ''),
          appliedBranchTransition,
        };
      } else if (frontendStaleReason) {
        backendVersionMismatch = {
          kind: 'stale_frontend',
          startedVersion: clientBootAnchor.startedVersion || infoStartedVer,
          diskVersion: diskCurrentVer || infoDiskVer || infoStartedVer,
          startedGitSha: clientBootAnchor.startedGitSha || infoStartedSha,
          diskGitSha: diskShortSha || infoStartedSha,
          apiRevision: rev,
          reason: frontendStaleReason,
          changedFiles: infoFiles.slice(0, 20),
          driftSummary: String(info.driftSummary || ''),
          diskFingerprint: String(info.diskFingerprint || ''),
          appliedBranchTransition,
        };
      } else if (info.versionDrifted) {
        backendVersionMismatch = {
          kind: 'version_drifted',
          startedVersion: infoStartedVer,
          diskVersion: infoDiskVer,
          startedGitSha: infoStartedSha,
          diskGitSha: diskShortSha,
          reason: String(info.driftReason || 'version_drifted'),
          changedFiles: infoFiles.slice(0, 20),
          driftSummary: String(info.driftSummary || ''),
          diskFingerprint: String(info.diskFingerprint || ''),
          appliedBranchTransition,
        };
      } else {
        backendVersionMismatch = null;
      }
      const appliedCurVer = String(info.appliedUpdate?.currentVersion || '')
        .trim()
        .replace(/^v/i, '');
      if (appliedCurVer && typeof pluginUpdateAppliedVersion !== 'undefined') {
        pluginUpdateAppliedVersion = appliedCurVer;
      }
    } else if (expectServerInfo || (fromState && !data.error && 'threads' in data)) {
      serverCapabilities = new Set();
      backendVersionMismatch = {
        kind: 'stale_backend',
        startedVersion: '',
        diskVersion: '',
        reason: 'missing_server_info',
      };
    }

    const nextKey = buildBackendMismatchSignature(backendVersionMismatch);
    const nextAppliedVer =
      typeof pluginUpdateAppliedVersion !== 'undefined'
        ? String(pluginUpdateAppliedVersion || '')
        : '';
    if (nextKey !== prevKey || nextAppliedVer !== prevAppliedVer) {
      if (typeof syncSettingsUpdateDot === 'function') syncSettingsUpdateDot();
      if (typeof renderBoardDriftNotice === 'function') renderBoardDriftNotice();
      if (
        typeof settingsScreenOpen !== 'undefined' &&
        settingsScreenOpen &&
        typeof renderUpdateCard === 'function'
      ) {
        renderUpdateCard();
      }
    }
    if (supportsDecisionCustomReply() !== prevCustomCap) {
      lastDecisionsRenderKey = '';
      if (cachedDecisions.length > 0 && typeof renderDecisionsPanel === 'function') {
        renderDecisionsPanel(cachedDecisions, { force: true });
      }
    }
    if (supportsTopicMemory() !== prevTopicCap || supportsLegacyTopicSplit() !== prevLegacySplitCap) {
      const lblMem = document.getElementById('lbl-lib-mem');
      if (lblMem) {
        lblMem.textContent = supportsTopicMemory() ? L().memThinIndexTitle : L().libMem;
      }
      lastMemoryTopicsKey = '';
      if (typeof renderMemoryUi === 'function' && memorySnapshot) {
        renderMemoryUi({ syncInputs: false });
      }
    }
    if (supportsWatchdogPatrol() !== prevWatchdogCap) {
      if (typeof lastBoardKey !== 'undefined') lastBoardKey = '';
      if (settingsScreenOpen && typeof renderWatchdogSettingsCard === 'function') {
        renderWatchdogSettingsCard(false);
      }
      if (typeof lastSnap !== 'undefined' && lastSnap && typeof renderBoardWatchdogChip === 'function') {
        renderBoardWatchdogChip(lastSnap);
      }
    }
    if (supportsThreadCancel() !== prevCancelCap) {
      if (
        typeof openThreadObj !== 'undefined' &&
        openThreadObj &&
        typeof syncSendButtonState === 'function'
      ) {
        syncSendButtonState();
      }
    }
    if (supportsSlashCommands() !== prevSlashCap) {
      if (typeof openThreadObj !== 'undefined' && openThreadObj && typeof renderThreadHeader === 'function') {
        renderThreadHeader(openThreadObj);
      }
      if (!supportsSlashCommands() && typeof resetSlashComposerState === 'function') {
        resetSlashComposerState({ resetCatalog: true });
      }
    }
    if (supportsCompactStatePayload() !== prevCompactCap) {
      if (typeof lastBoardKey !== 'undefined') lastBoardKey = '';
      if (typeof cachedArchivedLoaded !== 'undefined') cachedArchivedLoaded = false;
    }
    if (supportsBatchArchiveWorktrees() !== prevBatchArchiveCap) {
      if (typeof lastBoardKey !== 'undefined') lastBoardKey = '';
      if (typeof lastSnap !== 'undefined' && lastSnap && typeof renderBoard === 'function') {
        renderBoard(lastSnap);
      }
    }
    if (supportsCodexEngine() !== prevCodexCap) {
      if (typeof syncDispatchModeUi === 'function') {
        syncDispatchModeUi();
      }
      if (settingsScreenOpen && typeof renderCodexSettingsCard === 'function') {
        renderCodexSettingsCard(false);
      }
      if (supportsCodexEngine() && typeof loadCodexProbe === 'function' && !lastCodexProbe) {
        loadCodexProbe(false);
      }
    }
    if (
      supportsExternalCodexSessions() !== prevExtCodexCap ||
      (typeof supportsExternalCodexArchive === 'function' &&
        supportsExternalCodexArchive()) !== prevExtCodexArchiveCap
    ) {
      if (typeof lastExternalCodexRenderKey !== 'undefined') lastExternalCodexRenderKey = '';
      if (typeof lastExternalCodexHeaderKey !== 'undefined') lastExternalCodexHeaderKey = '';
      if (typeof lastExternalCodexListKey !== 'undefined') lastExternalCodexListKey = '';
      if (typeof renderExternalCodexSection === 'function') {
        renderExternalCodexSection(lastSnap);
      }
      if (
        typeof openExternalCodexSessionId !== 'undefined' &&
        openExternalCodexSessionId &&
        typeof openExternalCodexSessionObj !== 'undefined' &&
        openExternalCodexSessionObj &&
        typeof renderExternalCodexHeader === 'function'
      ) {
        renderExternalCodexHeader(openExternalCodexSessionObj);
      }
    }
    const nextDualGuardCap =
      typeof supportsDualInstallGuard === 'function' && supportsDualInstallGuard();
    const nextInstallGuardSig = JSON.stringify(
      (typeof lastServerInfoSnapshot !== 'undefined' && lastServerInfoSnapshot?.installGuard) || null,
    );
    if (nextInstallGuardSig !== prevInstallGuardSig || nextDualGuardCap !== prevDualGuardCap) {
      if (typeof renderBoardConflictNotice === 'function') renderBoardConflictNotice();
      if (
        typeof settingsScreenOpen !== 'undefined' &&
        settingsScreenOpen &&
        typeof renderInstallGuardSettingsCard === 'function'
      ) {
        renderInstallGuardSettingsCard();
      }
    }
    if (
      (typeof supportsMigrationTransitionNotice === 'function' &&
        supportsMigrationTransitionNotice()) !== prevMigCap
    ) {
      if (typeof lastBoardKey !== 'undefined') lastBoardKey = '';
      if (typeof lastSnap !== 'undefined' && lastSnap && typeof renderBoard === 'function') {
        renderBoard(lastSnap);
      }
    }
  }

  async function postApi(postPath, getFallbackPath, payload = {}, options = {}) {
    const {
      timeoutMs = 0,
      allowGetFallback = true,
      expectServerInfo = false,
    } = options || {};
    const postResult = await fetchJsonWithTimeout(
      postPath,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      {
        timeoutMs,
        returnRawOnStatus: allowGetFallback && getFallbackPath ? [404, 405] : [],
      },
    );

    if (!postResult.fallbackToGet) {
      const json = postResult.data;
      if (json?.locale) applyLocale(json.locale);
      inspectServerInfo(json, { expectServerInfo });
      return json;
    }

    // Only downgrade POST -> GET when POST explicitly received HTTP 404/405 (never replay on timeout/network/parse errors)
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(payload || {})) {
      if (v !== undefined && v !== null) {
        qs.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
      }
    }
    const fallbackUrl = `${getFallbackPath}?${qs}`;
    const getResult = await fetchJsonWithTimeout(fallbackUrl, { method: 'GET' }, { timeoutMs });
    const json2 = getResult.data;
    if (json2?.locale) applyLocale(json2.locale);
    inspectServerInfo(json2, { expectServerInfo });
    return json2;
  }

  // ---------- Rich Markdown, File Pills & Code Block Renderer ----------
  function extractFileExtBadge(label, uri) {
    const cleanRef = String(label || uri || '')
      .replace(/#L\d+(?:-L?\d+)?$/i, '')
      .split(/[\\/]/)
      .pop();
    const m = cleanRef && cleanRef.match(/\.([a-z0-9]{1,4})$/i);
    return m ? m[1].toUpperCase() : '';
  }

  function renderFilePillHtml(shortLabel, fileUri) {
    const ext = extractFileExtBadge(shortLabel, fileUri);
    return `<button type="button" class="file-pill" data-file-uri="${esc(fileUri)}" title="${esc(fileUri)}"><span class="file-pill-ext">${esc(ext)}</span><span>${esc(shortLabel)}</span></button>`;
  }

  function renderInlineMd(text) {
    let s = esc(text);
    s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
    );
    s = s.replace(/\[([^\]]+)\]\((file:\/\/\/[^\s)]+)\)/g, (_, label, uri) => {
      const ext = extractFileExtBadge(label, uri);
      return `<button type="button" class="file-pill" data-file-uri="${uri}" title="${uri}"><span class="file-pill-ext">${ext}</span><span>${label}</span></button>`;
    });
    return s;
  }

  const RENDER_MD_CACHE_MAX_ENTRIES = 240;
  const RENDER_MD_CACHE_MAX_ITEM_CHARS = 32_000;
  const RENDER_MD_CACHE_MAX_TOTAL_BYTES = 2 * 1024 * 1024;
  const renderMdCache = new Map();
  let renderMdCacheBytes = 0;
  const renderMdCacheStats = { hits: 0, misses: 0, evictions: 0, bypassed: 0 };

  function resetRenderMarkdownCache() {
    renderMdCache.clear();
    renderMdCacheBytes = 0;
    renderMdCacheStats.hits = 0;
    renderMdCacheStats.misses = 0;
    renderMdCacheStats.evictions = 0;
    renderMdCacheStats.bypassed = 0;
  }

  function getRenderMarkdownCacheStats() {
    return {
      size: renderMdCache.size,
      bytes: renderMdCacheBytes,
      hits: renderMdCacheStats.hits,
      misses: renderMdCacheStats.misses,
      evictions: renderMdCacheStats.evictions,
      bypassed: renderMdCacheStats.bypassed,
    };
  }

  function hashMarkdownSnippet(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  let codeBlockSeq = 0;
  function renderMarkdown(md) {
    if (!md) return '';
    const rawMd = String(md);
    const cacheLocale = typeof curLocale === 'string' && curLocale ? curLocale : 'en';
    const cacheKey = `${cacheLocale}\u0000${rawMd}`;
    if (renderMdCache.has(cacheKey)) {
      const hit = renderMdCache.get(cacheKey);
      renderMdCache.delete(cacheKey);
      renderMdCache.set(cacheKey, hit);
      renderMdCacheStats.hits += 1;
      return hit.html;
    }
    renderMdCacheStats.misses += 1;

    const t = L();
    const lines = rawMd.replace(/\r\n/g, '\n').split('\n');
    let html = '';
    let inCode = false;
    let codeLang = '';
    let codeBuf = [];
    let listType = '';
    let tableRows = [];
    let localCodeIdx = 0;

    const flushList = () => {
      if (listType) {
        html += `</${listType}>`;
        listType = '';
      }
    };
    const flushTable = () => {
      if (!tableRows.length) return;
      const parsed = tableRows.map((r) =>
        r
          .replace(/^\||\|$/g, '')
          .split('|')
          .map((c) => c.trim()),
      );
      if (parsed.length >= 2 && parsed[1].every((c) => /^[-:\s]+$/.test(c))) {
        const head = parsed[0].map((c) => `<th>${renderInlineMd(c)}</th>`).join('');
        const body = parsed
          .slice(2)
          .map((row) => `<tr>${row.map((c) => `<td>${renderInlineMd(c)}</td>`).join('')}</tr>`)
          .join('');
        html += `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
      } else {
        html += parsed.map((r) => `<p>${renderInlineMd(r.join(' | '))}</p>`).join('');
      }
      tableRows = [];
    };

    for (const line of lines) {
      const fenceMatch = line.trim().match(/^```([\w+-]*)/);
      if (fenceMatch) {
        flushList();
        flushTable();
        if (!inCode) {
          inCode = true;
          codeLang = fenceMatch[1] || 'code';
          codeBuf = [];
        } else {
          const rawCode = codeBuf.join('\n');
          const cid = `cb-${hashMarkdownSnippet(rawCode)}-${++localCodeIdx}`;
          codeBlockSeq += 1;
          html += `<div class="code-block"><div class="code-hdr"><span>${esc(codeLang)}</span><button type="button" class="code-copy" data-target="${cid}">${esc(t.copyBtn)}</button></div><pre><code id="${cid}">${esc(rawCode)}</code></pre></div>`;
          inCode = false;
          codeLang = '';
        }
        continue;
      }
      if (inCode) {
        codeBuf.push(line);
        continue;
      }
      if (/^\|.+\|$/.test(line.trim())) {
        flushList();
        tableRows.push(line.trim());
        continue;
      } else {
        flushTable();
      }
      const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
      if (hMatch) {
        flushList();
        html += `<h${hMatch[1].length}>${renderInlineMd(hMatch[2])}</h${hMatch[1].length}>`;
        continue;
      }
      if (line.startsWith('> ')) {
        flushList();
        html += `<blockquote>${renderInlineMd(line.slice(2))}</blockquote>`;
        continue;
      }
      const ulMatch = line.match(/^\s*[-*]\s+(.+)$/);
      if (ulMatch) {
        if (listType !== 'ul') {
          flushList();
          listType = 'ul';
          html += '<ul>';
        }
        html += `<li>${renderInlineMd(ulMatch[1])}</li>`;
        continue;
      }
      const olMatch = line.match(/^\s*\d+\.\s+(.+)$/);
      if (olMatch) {
        if (listType !== 'ol') {
          flushList();
          listType = 'ol';
          html += '<ol>';
        }
        html += `<li>${renderInlineMd(olMatch[1])}</li>`;
        continue;
      }
      flushList();
      if (line.trim() === '---' || line.trim() === '***') {
        html += '<hr>';
      } else if (line.trim()) {
        html += `<p>${renderInlineMd(line)}</p>`;
      }
    }

    if (inCode) {
      const rawCode = codeBuf.join('\n');
      const cid = `cb-${hashMarkdownSnippet(rawCode)}-${++localCodeIdx}`;
      codeBlockSeq += 1;
      html += `<div class="code-block"><div class="code-hdr"><span>${esc(codeLang || 'code')}</span><button type="button" class="code-copy" data-target="${cid}">${esc(t.copyBtn)}</button></div><pre><code id="${cid}">${esc(rawCode)}</code></pre></div>`;
    }
    flushList();
    flushTable();

    const entryBytes = (cacheKey.length + html.length) * 2;
    const maxItemBytes = RENDER_MD_CACHE_MAX_ITEM_CHARS * 4;
    if (rawMd.length <= RENDER_MD_CACHE_MAX_ITEM_CHARS && entryBytes <= maxItemBytes) {
      while (
        renderMdCache.size >= RENDER_MD_CACHE_MAX_ENTRIES ||
        (renderMdCache.size > 0 &&
          renderMdCacheBytes + entryBytes > RENDER_MD_CACHE_MAX_TOTAL_BYTES)
      ) {
        const oldestKey = renderMdCache.keys().next().value;
        const oldestVal = renderMdCache.get(oldestKey);
        renderMdCache.delete(oldestKey);
        renderMdCacheBytes = Math.max(0, renderMdCacheBytes - (oldestVal?.bytes || 0));
        renderMdCacheStats.evictions += 1;
      }
      renderMdCache.set(cacheKey, { html, bytes: entryBytes });
      renderMdCacheBytes += entryBytes;
    } else {
      renderMdCacheStats.bypassed += 1;
    }
    return html;
  }

  function bindStreamInteractiveElements(container) {
    if (!container) return;
    if (
      container.dataset?.streamClickDelegated === '1' ||
      container.closest?.('[data-stream-click-delegated="1"]')
    ) {
      return;
    }
    if (typeof container.addEventListener === 'function' && container.dataset) {
      container.dataset.streamClickDelegated = '1';
      container.addEventListener('click', (e) => {
        const copyBtn = e.target?.closest?.('.code-copy');
        if (copyBtn) {
          const codeEl =
            copyBtn.closest?.('.code-block')?.querySelector?.('pre > code, code') ||
            (copyBtn.dataset?.target && typeof document !== 'undefined'
              ? document.getElementById(copyBtn.dataset.target)
              : null);
          if (!codeEl) return;
          copyText(codeEl.textContent || '');
          const t = L();
          copyBtn.textContent = `✓ ${t.copiedCode}`;
          setTimeout(() => {
            copyBtn.textContent = L().copyBtn;
          }, 1400);
          return;
        }
        const pill = e.target?.closest?.('.file-pill');
        if (pill) {
          e.preventDefault?.();
          e.stopPropagation?.();
          const uri = pill.dataset?.fileUri || '';
          if (!uri) return;
          if (typeof window !== 'undefined' && window.sidecar?.ui?.toggleAuxPane) {
            try {
              window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri });
              return;
            } catch {
              // Fallback to clipboard copy
            }
          }
          copyText(uri, L().copiedPath);
          return;
        }
        const msgCopyBtn = e.target?.closest?.('[data-copy-msg]');
        if (msgCopyBtn) {
          const msgId = msgCopyBtn.dataset?.copyMsg;
          const item = (lastRenderedItems || []).find((x) => x.id === msgId);
          if (!item?.text) return;
          copyText(item.text, L().copiedCode);
          msgCopyBtn.innerHTML = ICONS.check;
          setTimeout(() => {
            msgCopyBtn.innerHTML = ICONS.copy;
          }, 1200);
        }
      });
      return;
    }

    container.querySelectorAll('.code-copy').forEach((btn) => {
      btn.addEventListener('click', () => {
        const codeEl =
          btn.closest?.('.code-block')?.querySelector?.('pre > code, code') ||
          document.getElementById(btn.dataset.target);
        if (!codeEl) return;
        copyText(codeEl.textContent || '');
        const t = L();
        btn.textContent = `✓ ${t.copiedCode}`;
        setTimeout(() => {
          btn.textContent = L().copyBtn;
        }, 1400);
      });
    });

    container.querySelectorAll('.file-pill').forEach((pill) => {
      pill.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const uri = pill.dataset.fileUri || '';
        if (!uri) return;
        if (window.sidecar?.ui?.toggleAuxPane) {
          try {
            window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri });
            return;
          } catch {
            // Fallback to clipboard copy
          }
        }
        copyText(uri, L().copiedPath);
      });
    });

    container.querySelectorAll('[data-copy-msg]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const msgId = btn.dataset.copyMsg;
        const item = (lastRenderedItems || []).find((x) => x.id === msgId);
        if (!item?.text) return;
        copyText(item.text, L().copiedCode);
        btn.innerHTML = ICONS.check;
        setTimeout(() => {
          btn.innerHTML = ICONS.copy;
        }, 1200);
      });
    });
  }

  // ---------- Swarm-Style Overview Cards, .o2-th Cards & Dual Navigation ----------
  function optimisticallyMarkThreadIdle(threadId) {
    if (!lastSnap || !Array.isArray(lastSnap.threads)) return;
    const item = lastSnap.threads.find((x) => x.threadId === threadId);
    if (
      item &&
      item.bucket === 'waiting' &&
      item.waitingReason !== 'error' &&
      !(item.codex?.abnormalExit && !item.canceledAt)
    ) {
      item.bucket = 'idle';
      item.waitingReason = '';
      item.viewedAt = new Date().toISOString();
      renderBoard(lastSnap);
    }
  }

  function openThreadPrimary(threadId) {
    if (!threadId) return;
    openThreadDrawer(threadId);
  }

  /**
   * Build structured inline subtitle segments (without ASCII pipe concatenation).
   */
  function computeInlineSubtitleParts(th) {
    const t = L();
    if (th.bucket === 'working') {
      if (th.stepsProgress?.currentTitle) {
        return [{ kind: 'activity', text: th.stepsProgress.currentTitle }];
      }
      if (th.activeToolObj) {
        const label = formatToolLabel(th.activeToolObj.category, th.activeToolObj.target);
        if (label) return [{ kind: 'activity', text: label }];
      }
      if (th.activeTool) {
        const norm = normalizeActivityText(th.activeTool);
        if (norm) return [{ kind: 'activity', text: norm }];
      }
      return [{ kind: 'activity', text: t.subWorkingDefault }];
    }
    if (th.bucket === 'waiting') {
      if (th.waitingReason === 'error' || (th.codex?.abnormalExit && !th.canceledAt)) {
        const firstErrLine = sanitizeModelDisplayText(
          String(th.codex?.lastError || '').split(/\r?\n/)[0] || '',
        ).trim();
        return [{ kind: 'status-err', text: firstErrLine || t.subErrorDefault }];
      }
      if (th.waitingReason === 'confirm') {
        return [{ kind: 'status-warn', text: t.subWaitingConfirm }];
      }
      return [
        { kind: 'primary', text: t.subWaitingReviewPrimary || t.subWaitingReview },
        ...(t.subWaitingReviewAction ? [{ kind: 'hint', text: t.subWaitingReviewAction }] : []),
      ];
    }
    const synced = Boolean(th.pushedToCoordinatorAt || th.notifiedCoordinatorAt);
    const isCherryPicked = Boolean(th.git?.merged && th.git?.mergeMethod === 'cherry-pick');
    const isMerged =
      typeof th.git?.merged === 'boolean' ? th.git.merged : (Number(th.git?.aheadCount) || 0) === 0;
    const unmergedCommits = isMerged ? 0 : Number(th.git?.aheadCount) || 0;
    const dirtyCount = Number(th.git?.dirtyCount) || 0;

    if (unmergedCommits > 0 && dirtyCount > 0) {
      return [
        { kind: 'commits', text: t.subCommits(unmergedCommits) },
        { kind: 'dirty', text: t.subDirty(dirtyCount) },
      ];
    }
    if (unmergedCommits > 0) {
      const parts = [{ kind: 'commits', text: t.subCommits(unmergedCommits) }];
      if (th.branch) parts.push({ kind: 'branch', text: th.branch });
      return parts;
    }
    if (isCherryPicked && dirtyCount > 0) {
      return [
        { kind: 'cherry', text: t.wtCherryPicked },
        { kind: 'dirty', text: t.subDirty(dirtyCount) },
      ];
    }
    if (dirtyCount > 0) {
      const parts = [{ kind: 'dirty', text: t.subDirty(dirtyCount) }];
      if (th.branch) parts.push({ kind: 'branch', text: th.branch });
      return parts;
    }
    if (isCherryPicked) {
      const parts = [{ kind: 'cherry', text: t.wtCherryPicked }];
      if (th.branch) parts.push({ kind: 'branch', text: th.branch });
      return parts;
    }
    if (synced && th.branch) {
      return [
        { kind: 'branch', text: th.branch },
        { kind: 'synced', text: t.subSyncedCoord },
      ];
    }
    if (synced) return [{ kind: 'synced', text: t.subSyncedCoord }];
    if (th.branch) return [{ kind: 'branch', text: th.branch }];
    return [{ kind: 'ready', text: t.subIdleReady }];
  }

  /**
   * Plain-text fallback for inline subtitle (used in aria-label, tooltips, and tests).
   */
  function computeInlineSubtitle(th) {
    const t = L();
    const sep = t.inlineMetaJoinSep || (curLocale === 'en' ? ', ' : '，');
    return computeInlineSubtitleParts(th)
      .map((p) => p?.text)
      .filter(Boolean)
      .join(sep);
  }

  /**
   * Render structured inline subtitle fragments separated by subtle CSS hairlines.
   */
  function renderInlineSubtitleHtml(th) {
    return computeInlineSubtitleParts(th)
      .filter((p) => p && p.text)
      .map((p) => {
        const cls = ['sub-frag', p.kind ? `is-${p.kind}` : ''].filter(Boolean).join(' ');
        const titleAttr = p.kind === 'branch' || p.kind === 'activity' ? ` title="${esc(p.text)}"` : '';
        return `<span class="${cls}"${titleAttr}><span class="sub-frag-text">${esc(p.text)}</span></span>`;
      })
      .join('');
  }

  function renderTasksProgressRingSvg(doneCount, waitCount, runCount, totalCount) {
    const C = 37.7; // 2 * pi * 6
    const safeTotal = Math.max(1, totalCount);
    const doneLen = (doneCount / safeTotal) * C;
    const waitLen = (waitCount / safeTotal) * C;
    const runLen = (runCount / safeTotal) * C;

    let segs = '';
    if (doneLen > 0.2) {
      segs += `<circle class="seg" cx="8" cy="8" r="6" stroke-width="2" stroke-dasharray="${doneLen.toFixed(2)} ${C}"/>`;
    }
    if (waitLen > 0.2) {
      segs += `<circle class="seg warn" cx="8" cy="8" r="6" stroke-width="2" stroke-dasharray="${waitLen.toFixed(2)} ${C}" stroke-dashoffset="${(-doneLen).toFixed(2)}"/>`;
    }
    if (runLen > 0.2) {
      segs += `<circle class="seg run" cx="8" cy="8" r="6" stroke-width="2" stroke-dasharray="${runLen.toFixed(2)} ${C}" stroke-dashoffset="${(-(doneLen + waitLen)).toFixed(2)}"/>`;
    }

    return `
      <svg class="tasks-ring" viewBox="0 0 16 16" aria-hidden="true">
        <circle class="trk" cx="8" cy="8" r="6" stroke-width="2"/>
        ${segs}
      </svg>
    `;
  }

  function renderSwarmRow(th) {
    const t = L();
    const isWorking = th.bucket === 'working';
    const isWaiting = th.bucket === 'waiting';
    const isArchived = Boolean(th.archived);
    const isErrorState =
      !isArchived &&
      !isWorking &&
      (th.waitingReason === 'error' || (Boolean(th.codex?.abnormalExit) && !th.canceledAt));
    const activeWorkerId = getActiveMainWorkerConvId();
    const isActiveMain = Boolean(
      activeWorkerId && th.conversationId && th.conversationId === activeWorkerId,
    );
    const sub = computeInlineSubtitle(th);
    const subHtml =
      typeof renderInlineSubtitleHtml === 'function'
        ? renderInlineSubtitleHtml(th)
        : `<span class="sub-frag"><span class="sub-frag-text">${esc(sub)}</span></span>`;
    const relTs = String(th.updatedAt || th.createdAt || '').trim();
    const ago = relTime(relTs);

    let leftIco = ICONS.doneCheck;
    if (isArchived) leftIco = ICONS.archCheck;
    else if (isWorking) leftIco = ICONS.rowSpinner;
    else if (isWaiting || isErrorState) leftIco = ICONS.waitAlert;

    const rawLocalId = String(th.localId || th.displayId || '').trim();
    const displayId = /^thr-\d+$/i.test(rawLocalId)
      ? rawLocalId.toLowerCase()
      : th.threadId && !/^pt-[a-f0-9]+-/i.test(String(th.threadId))
        ? String(th.threadId)
        : Number(th.projectSeq) > 0
          ? `thr-${String(Number(th.projectSeq)).padStart(3, '0')}`
          : rawLocalId || String(th.threadId || '');
    const tidPillHtml = `<span class="tid-pill" title="${esc(displayId)}" data-thread-id="${esc(th.threadId || '')}">${esc(displayId)}</span>`;
    const isCodexRow = typeof isCodexThread === 'function' && isCodexThread(th);
    const enginePillHtml = isCodexRow
      ? `<span class="o2-engine-badge" title="${esc(t.fEngineCodex)}">${esc(t.codexBadgeLabel)}</span>`
      : '';

    let restRight = '';
    if (isWorking) {
      const sp = th.stepsProgress;
      if (sp && sp.total > 0) {
        restRight = `${enginePillHtml}<span class="step-pill">${sp.done}/${sp.total}</span>${tidPillHtml}`;
      } else if (th.toolStepCount > 0) {
        restRight = `${enginePillHtml}<span class="step-pill">${esc(t.stepsUnit(th.toolStepCount))}</span>${tidPillHtml}`;
      } else {
        restRight = `${enginePillHtml}${tidPillHtml}`;
      }
    } else {
      restRight = `${enginePillHtml}${tidPillHtml}${
        ago
          ? `<span class="time-lbl" data-rel-ts="${esc(relTs)}" data-rel-fmt="short">${esc(ago)}</span>`
          : ''
      }`;
    }

    const acts = [];
    if (isWaiting && !isArchived && !isErrorState) {
      acts.push(
        `<button type="button" class="row-act act-mark-read" data-action="mark-read" data-id="${esc(th.threadId)}" title="${esc(t.actMarkReadTip)}">${ICONS.check}</button>`,
      );
    }
    acts.push(
      `<button type="button" class="row-act" data-action="preview" data-id="${esc(th.threadId)}">${esc(t.actPreview)}</button>`,
    );
    if (
      typeof canOpenThreadInMain === 'function'
        ? canOpenThreadInMain(th)
        : Boolean(th.conversationId) && !isCodexRow
    ) {
      acts.push(
        `<button type="button" class="row-act" data-action="popout" data-id="${esc(th.threadId)}" title="${esc(t.popoutTip)}">${ICONS.popout}</button>`,
      );
    }
    if (th.worktreePath) {
      acts.push(
        `<button type="button" class="row-act" data-action="copy-wt" data-wt="${esc(th.worktreePath)}">${esc(t.actFolder)}</button>`,
      );
    }
    if (!isArchived) {
      acts.push(
        `<button type="button" class="row-act" data-action="archive" data-id="${esc(th.threadId)}" data-wt="${th.worktreePath ? '1' : '0'}">${esc(t.actArchive)}</button>`,
      );
    } else if (th.worktreePath) {
      acts.push(
        `<button type="button" class="row-act act-clean-wt" data-action="clean-wt" data-id="${esc(th.threadId)}" title="${esc(t.actCleanWtTip)}">${esc(t.actCleanWt)}</button>`,
      );
    }

    const subCls = isWorking ? 'qrow-sub animate-shimmer-text' : 'qrow-sub';
    const rowCls = `qrow two-line${isActiveMain ? ' active-main' : ''}${isErrorState ? ' is-error' : ''}${isArchived && th.worktreePath ? ' arch-has-wt' : ''}`;

    const rowTitleTip = displayId ? `[${displayId}] ${th.title || ''}` : th.displayTitle || th.title;
    return `
      <div class="${rowCls}" data-tid="${esc(th.threadId)}" title="${esc(rowTitleTip)}">
        <div class="qrow-left">
          ${leftIco}
          <div class="qrow-main">
            <span class="qrow-title">${esc(th.title)}</span>
            <span class="${subCls}" aria-label="${esc(sub)}">${subHtml}</span>
          </div>
        </div>
        <div class="qrow-right">
          <div class="qrow-rest">${restRight}</div>
          <div class="qrow-acts">${acts.join('')}</div>
        </div>
      </div>
    `;
  }

  function renderRunningCard(working) {
    if (!working.length) return '';
    const t = L();
    return `
      <div class="pt-card running-card">
        <div class="running-hdr">
          <span class="run-dot" aria-hidden="true"></span>
          <span class="running-title">${esc(t.cardRunning)}</span>
          <span class="running-count">${working.length}</span>
        </div>
        <div class="running-list">
          ${working.map(renderSwarmRow).join('')}
        </div>
      </div>
    `;
  }

  function renderTasksCard(waiting, idle, workingCount, totalCount) {
    const t = L();
    const nonRunningCount = waiting.length + idle.length;
    if (totalCount === 0) return '';

    const ringSvg = renderTasksProgressRingSvg(
      idle.length,
      waiting.length,
      workingCount,
      totalCount,
    );
    const waitChipHtml =
      waiting.length > 0
        ? `<span class="tasks-chip warn"><i></i><span>${esc(t.waitingChip(waiting.length))}</span></span>`
        : '';

    const canFold = nonRunningCount > 0;
    const isCollapsed = canFold && tasksCardCollapsed;

    let bodyHtml = '';
    if (nonRunningCount > 0) {
      if (sortMode === 'recent') {
        const merged = [...waiting, ...idle].sort((a, b) =>
          String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)),
        );
        bodyHtml = `
          <div class="tasks-body">
            <div class="tasks-subsec">
              <div class="tasks-subhead">${esc(t.subheadRecent(merged.length))}</div>
              ${merged.map(renderSwarmRow).join('')}
            </div>
          </div>
        `;
      } else {
        const subsecs = [];
        if (waiting.length > 0) {
          subsecs.push(`
            <div class="tasks-subsec">
              <div class="tasks-subhead warn">${esc(t.subheadWaiting(waiting.length))}</div>
              ${waiting.map(renderSwarmRow).join('')}
            </div>
          `);
        }
        if (idle.length > 0) {
          subsecs.push(`
            <div class="tasks-subsec">
              <div class="tasks-subhead">${esc(t.subheadCompleted(idle.length))}</div>
              ${idle.map(renderSwarmRow).join('')}
            </div>
          `);
        }
        bodyHtml = `<div class="tasks-body">${subsecs.join('')}</div>`;
      }
    }

    return `
      <div class="tasks-card${isCollapsed ? ' collapsed' : ''}" id="tasks-progress-card">
        <button type="button" class="tasks-hdr" data-action="toggle-tasks"${canFold ? '' : ' disabled'}>
          ${ringSvg}
          <span class="tasks-hdr-title">${t.tasksHdrHtml(idle.length, totalCount)}</span>
          <span class="tasks-hdr-right">
            ${waitChipHtml}
            ${canFold ? `<span class="tasks-chev">${ICONS.chevronUp}</span>` : ''}
          </span>
        </button>
        ${bodyHtml}
      </div>
    `;
  }

  function isThreadCardOpen(th) {
    if (threadOpenState.has(th.threadId)) {
      return Boolean(threadOpenState.get(th.threadId));
    }
    return th.bucket === 'working' || th.bucket === 'waiting';
  }

  function renderSegmentedMbar(th, isWorking) {
    const steps = Array.isArray(th.stepsList) ? th.stepsList : null;
    if (steps && steps.length > 0) {
      const bars = steps
        .map((s) => {
          const st = String(s.status || '');
          const cls =
            st === 'done' || st === 'skipped'
              ? 'done'
              : st === 'in_progress'
                ? 'running'
                : st === 'failed'
                  ? 'blocked'
                  : 'queued';
          return `<i class="${cls}"></i>`;
        })
        .join('');
      return `<span class="o2-mbar" aria-hidden="true">${bars}</span>`;
    }
    const sp = th.stepsProgress;
    if (sp && sp.total > 0) {
      const segs = [];
      const total = Math.min(sp.total, 12);
      const done = Math.min(sp.done, total);
      for (let i = 0; i < total; i++) {
        if (i < done) segs.push('<i class="done"></i>');
        else if (i === done && isWorking) segs.push('<i class="running"></i>');
        else segs.push('<i class="queued"></i>');
      }
      return `<span class="o2-mbar" aria-hidden="true">${segs.join('')}</span>`;
    }
    return '';
  }

  function formatTokenCount(raw, { millionThreshold = 700_000 } = {}) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return '0';
    if (n < 1000) return String(Math.round(n));
    if (n < millionThreshold) {
      if (n < 100_000) {
        const k = n / 1000;
        const formatted = k.toFixed(1).replace(/\.0$/, '');
        return `${formatted}K`;
      }
      return `${Math.round(n / 1000)}K`;
    }
    const m = n / 1_000_000;
    const formatted =
      m >= 100
        ? String(Math.round(m))
        : m >= 10
          ? m.toFixed(1).replace(/\.0$/, '')
          : m.toFixed(2).replace(/0$/, '').replace(/\.0$/, '');
    return `${formatted}M`;
  }

  function formatDuration(ms, t = null) {
    const raw = Number(ms);
    if (!Number.isFinite(raw) || raw <= 0) return '0s';
    if (raw < 1000) return '<1s';
    const totalSec = Math.floor(raw / 1000);
    if (totalSec < 60) return `${totalSec}s`;
    const totalMin = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    if (totalMin < 60) {
      return sec > 0 ? `${totalMin}m ${sec}s` : `${totalMin}m`;
    }
    const hr = Math.floor(totalMin / 60);
    const min = totalMin % 60;
    return min > 0 ? `${hr}h ${min}m` : `${hr}h`;
  }

  function parseDurationEpochMs(value) {
    if (typeof value === 'number') {
      return Number.isFinite(value) && value > 0 ? value : NaN;
    }
    if (typeof value === 'string' && value.trim()) {
      const ts = Date.parse(value);
      return Number.isFinite(ts) && ts > 0 ? ts : NaN;
    }
    return NaN;
  }

  function computeLiveDurationMs(th, nowMs = Date.now()) {
    if (!th || typeof th !== 'object') return null;
    const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const d = th.duration;
    const isArchived = Boolean(th.archived);
    const isRunning =
      !isArchived &&
      (th.bucket === 'working' ||
        th.runState === 'RUN_STATE_RUNNING' ||
        Boolean(th.hasPendingBgTask));

    if (d && typeof d === 'object') {
      const activeStartMs = parseDurationEpochMs(d.activeRunStartedAt);
      if (isRunning && Number.isFinite(activeStartMs)) {
        const completedMs = Math.max(0, Number(d.completedMs) || 0);
        const currentTurnMs = Math.max(0, safeNow - activeStartMs);
        return completedMs + currentTurnMs;
      }
      const totalMs = Number(d.totalMs);
      if (Number.isFinite(totalMs) && totalMs >= 0) {
        return totalMs;
      }
      const completedMs = Number(d.completedMs);
      if (Number.isFinite(completedMs) && completedMs >= 0) {
        return completedMs;
      }
    }

    const createdMs = parseDurationEpochMs(th.createdAt);
    if (Number.isFinite(createdMs)) {
      if (isRunning) {
        return Math.max(0, safeNow - createdMs);
      }
      const endMs = parseDurationEpochMs(th.lastCompletedAt || th.updatedAt);
      if (Number.isFinite(endMs)) {
        return Math.max(0, endMs - createdMs);
      }
    }
    return null;
  }

  function formatDurationCreatedAt(isoStr) {
    if (!isoStr) return '';
    const ts = Date.parse(String(isoStr));
    if (!Number.isFinite(ts)) return '';
    const d = new Date(ts);
    const pad2 = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function buildThreadDurationTelemetry(th, nowMs = Date.now(), t = L()) {
    const liveMs = computeLiveDurationMs(th, nowMs);
    if (liveMs === null || !Number.isFinite(liveMs) || liveMs < 0) {
      return null;
    }
    const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const d = th?.duration && typeof th.duration === 'object' ? th.duration : null;
    const isArchived = Boolean(th?.archived);
    const isRunning =
      !isArchived &&
      (th?.bucket === 'working' ||
        th?.runState === 'RUN_STATE_RUNNING' ||
        Boolean(th?.hasPendingBgTask));
    const activeStartMs = d ? parseDurationEpochMs(d.activeRunStartedAt) : NaN;

    let turnMs = liveMs;
    if (d) {
      if (isRunning && Number.isFinite(activeStartMs)) {
        turnMs = Math.max(0, safeNow - activeStartMs);
      } else {
        const rawTurn = Number(d.currentTurnMs);
        turnMs = Number.isFinite(rawTurn) && rawTurn >= 0 ? rawTurn : liveMs;
      }
    }
    const rawTurns = d ? Number(d.turns) : 1;
    const turns = Number.isFinite(rawTurns) && rawTurns > 0 ? Math.floor(rawTurns) : 1;
    const created = formatDurationCreatedAt(th?.createdAt);
    const totalText = formatDuration(liveMs, t);
    const turnText = formatDuration(turnMs, t);
    const tip =
      typeof t.usageDurationTip === 'function'
        ? t.usageDurationTip({ total: totalText, turn: turnText, turns, created })
        : `${totalText} | ${turnText} | ${turns}`;

    return {
      liveMs,
      turnMs,
      turns,
      isRunning,
      text: totalText,
      tip,
    };
  }

  function renderThreadUsageRow(th, nowMs = Date.now()) {
    if (!th || typeof th !== 'object') return '';
    const t = L();
    const u = th.usage;
    const totalTokens = u && typeof u === 'object' ? Number(u.totalTokens) || 0 : 0;
    const contextTokens = u && typeof u === 'object' ? Number(u.contextTokens) || 0 : 0;
    const hasUsage = Boolean(u && typeof u === 'object' && (totalTokens > 0 || contextTokens > 0));
    const durInfo =
      typeof buildThreadDurationTelemetry === 'function'
        ? buildThreadDurationTelemetry(th, nowMs, t)
        : null;

    if (!hasUsage && !durInfo) return '';

    const parts = [];
    if (hasUsage) {
      const inputTokens = Number(u.inputTokens) || 0;
      const outputTokens = Number(u.outputTokens) || 0;
      const cacheReadTokens = Number(u.cacheReadTokens) || 0;
      const compactLimit = Number(u.compactLimit) || 0;
      const compactCount = Math.max(0, Math.floor(Number(u.compactCount) || 0));

      let compactPercent = null;
      if (compactLimit > 0) {
        const rawPct =
          u.compactPercent !== null &&
          u.compactPercent !== undefined &&
          Number.isFinite(Number(u.compactPercent))
            ? Number(u.compactPercent)
            : Math.round((contextTokens / compactLimit) * 100);
        compactPercent = Math.min(100, Math.max(0, Math.round(rawPct)));
      }

      const totalText = formatTokenCount(totalTokens);
      const detailTip = t.usageDetailTip(
        formatTokenCount(inputTokens, { millionThreshold: 1_000_000 }),
        formatTokenCount(outputTokens, { millionThreshold: 1_000_000 }),
        formatTokenCount(cacheReadTokens, { millionThreshold: 1_000_000 }),
      );

      if (totalTokens > 0) {
        parts.push(
          `<span class="o2-usage-item o2-usage-tokens" title="${esc(detailTip)}"><span class="o2-usage-lbl">${esc(t.usageTokensLabel)}</span><b class="o2-usage-val tabular">${esc(totalText)}</b></span>`,
        );
      }

      if (contextTokens > 0) {
        const ctxText = formatTokenCount(contextTokens, { millionThreshold: 1_000_000 });
        if (compactLimit > 0 && compactPercent !== null) {
          const limitText = formatTokenCount(compactLimit, { millionThreshold: 1_000_000 });
          const toneCls = compactPercent >= 90 ? 'danger' : compactPercent >= 70 ? 'warn' : 'ok';
          const emptyAttr = compactPercent === 0 ? ' data-empty="true"' : '';
          parts.push(
            `<span class="o2-usage-item o2-usage-compact"><span class="o2-usage-lbl">${esc(t.usageCompactLine)}</span><span class="o2-usage-bar" aria-hidden="true"><i class="${toneCls}" style="width:${compactPercent}%"${emptyAttr}></i></span><span class="o2-usage-val tabular">${esc(ctxText)} / ${esc(limitText)} (${compactPercent}%)</span></span>`,
          );
        } else {
          parts.push(
            `<span class="o2-usage-item o2-usage-compact"><span class="o2-usage-lbl">${esc(t.usageCompactLine)}</span><span class="o2-usage-val tabular">${esc(ctxText)}</span></span>`,
          );
        }
      }

      parts.push(
        `<span class="o2-usage-pill${compactCount > 0 ? ' has-compacts' : ''} tabular">${esc(t.usageCompacts(compactCount))}</span>`,
      );
    }

    if (durInfo) {
      const runCls = durInfo.isRunning ? ' is-running' : '';
      const tidAttr = th.threadId ? ` data-duration-thread="${esc(th.threadId)}"` : '';
      parts.push(
        `<span class="o2-usage-item o2-usage-duration${runCls}"${tidAttr} title="${esc(durInfo.tip)}"><span class="o2-usage-lbl">${esc(t.usageDurationLabel || 'Runtime')}</span><b class="o2-usage-val tabular">${esc(durInfo.text)}</b></span>`,
      );
    }

    return `<div class="o2-th-usage">${parts.join('')}</div>`;
  }

  function getLocalizedDecisionDisplay(dec) {
    const t = L();
    if (!dec || dec.source !== 'auto') {
      return {
        title: String(dec?.title || ''),
        summary: String(dec?.summary || ''),
        options: Array.isArray(dec?.options) ? dec.options : [],
      };
    }
    const baseOpts = Array.isArray(dec.options) ? dec.options : [];
    const thTitle =
      dec.threadTitle ||
      dec.threadLocalId ||
      (dec.threadId && !/^pt-[a-f0-9]+-/i.test(String(dec.threadId)) ? dec.threadId : '') ||
      (Number(dec.threadProjectSeq) > 0
        ? `thr-${String(Number(dec.threadProjectSeq)).padStart(3, '0')}`
        : dec.threadId || '');
    if (dec.autoKind === 'worktree_merge_ready') {
      return {
        title: t.decisionAutoMergeTitle,
        summary: t.decisionAutoMergeSummary(thTitle, dec.branch || '', Number(dec.aheadCount) || 0),
        options: baseOpts.map((o) =>
          o.action === 'dismiss'
            ? { ...o, label: t.decisionDismissBtn }
            : { ...o, label: t.decisionAutoMergeBtn },
        ),
      };
    }
    if (dec.autoKind === 'worktree_archive_ready') {
      const isCherry = dec.mergeMethod === 'cherry-pick';
      return {
        title: t.decisionAutoArchiveTitle(isCherry),
        summary: t.decisionAutoArchiveSummary(thTitle, dec.branch || ''),
        options: baseOpts.map((o) =>
          o.action === 'dismiss'
            ? { ...o, label: t.decisionDismissBtn }
            : { ...o, label: t.decisionAutoArchiveBtn },
        ),
      };
    }
    if (dec.autoKind === 'watchdog_stalled') {
      const durSec = Math.max(1, Math.round((Number(dec.stalledDurationMs) || 0) / 1000));
      const durMin = Math.floor(durSec / 60);
      const durRem = durSec % 60;
      const durText = typeof t.fmtDuration === 'function' ? t.fmtDuration(durMin, durRem) : `${durMin}m`;
      return {
        title: t.decisionAutoStallTitle || String(dec.title || ''),
        summary:
          typeof t.decisionAutoStallSummary === 'function'
            ? t.decisionAutoStallSummary(thTitle, durText)
            : String(dec.summary || ''),
        options: baseOpts.map((o) =>
          o.action === 'dismiss'
            ? { ...o, label: t.decisionAutoStallSnoozeBtn || t.decisionDismissBtn }
            : { ...o, label: t.decisionAutoStallInspectBtn || o.label },
        ),
      };
    }
    return {
      title: String(dec.title || ''),
      summary: String(dec.summary || ''),
      options: baseOpts,
    };
  }

  function renderDecisionsPanelHtml(
    decisions,
    { collapsed = false, busyIds = null, expandedIds = null, drafts = null, customReplyEnabled = null } = {},
  ) {
    if (!Array.isArray(decisions) || decisions.length === 0) return '';
    const t = L();
    const maxCustomLen =
      typeof MAX_DECISION_CUSTOM_MESSAGE_LEN === 'number' ? MAX_DECISION_CUSTOM_MESSAGE_LEN : 2000;
    const allowCustomReply =
      typeof customReplyEnabled === 'boolean'
        ? customReplyEnabled
        : typeof serverCapabilities !== 'undefined'
          ? serverCapabilities.has('decision_custom_reply')
          : true;
    const busySet =
      busyIds && typeof busyIds.has === 'function' ? busyIds : pendingDecisionIds;
    const expandedSet =
      expandedIds && typeof expandedIds.has === 'function'
        ? expandedIds
        : typeof expandedCustomDecisionIds !== 'undefined'
          ? expandedCustomDecisionIds
          : null;
    const draftMap =
      drafts && typeof drafts.get === 'function'
        ? drafts
        : typeof decisionCustomDrafts !== 'undefined'
          ? decisionCustomDrafts
          : null;

    const cardsHtml = decisions
      .map((dec) => {
        const isAuto = dec.source === 'auto';
        const isBusy = busySet.has(dec.id);
        const isCustomOpen = Boolean(allowCustomReply && expandedSet && expandedSet.has(dec.id));
        const draftVal = draftMap && draftMap.has(dec.id) ? String(draftMap.get(dec.id) || '') : '';
        const hasDraft = Boolean(draftVal.trim());
        const view = getLocalizedDecisionDisplay(dec);
        const hasMetaRow = Boolean(dec.threadId || isAuto);
        const dismissBtnHtml = `
          <button type="button" class="dec-dismiss-btn" data-dec-dismiss="${esc(dec.id)}" title="${esc(t.decisionDismissTip)}" aria-label="${esc(t.decisionDismissTip)}"${isBusy ? ' disabled' : ''}>
            ${ICONS.close}
          </button>
        `;
        const rawDecLocal = String(dec.threadLocalId || '').trim();
        const decDisplayTid = /^thr-\d+$/i.test(rawDecLocal)
          ? rawDecLocal.toLowerCase()
          : dec.threadId && !/^pt-[a-f0-9]+-/i.test(String(dec.threadId))
            ? String(dec.threadId)
            : Number(dec.threadProjectSeq) > 0
              ? `thr-${String(Number(dec.threadProjectSeq)).padStart(3, '0')}`
              : rawDecLocal || String(dec.threadId || '');
        const decTidTip = t.decisionThreadTip(decDisplayTid);
        const topHtml = hasMetaRow
          ? `
            <div class="decision-top">
              ${
                dec.threadId
                  ? `<button type="button" class="dec-thread-badge" data-dec-thread="${esc(dec.threadId)}" title="${esc(decTidTip)}">${esc(decDisplayTid)}</button>`
                  : ''
              }
              ${isAuto ? `<span class="dec-auto-tag">${esc(t.decisionAutoTag)}</span>` : ''}
              ${dismissBtnHtml}
            </div>
            <div class="decision-title">${esc(view.title)}</div>
          `
          : `
            <div class="decision-top">
              <div class="decision-title">${esc(view.title)}</div>
              ${dismissBtnHtml}
            </div>
          `;
        const summaryHtml = view.summary
          ? `<div class="decision-summary" title="${esc(view.summary)}">${esc(view.summary)}</div>`
          : '';
        const opts = (view.options || []).slice(0, 3);
        const optBtnsHtml = opts
          .map((opt) => {
            const styleCls =
              opt.style === 'primary'
                ? 'dec-btn-primary'
                : opt.style === 'danger'
                  ? 'dec-btn-danger'
                  : 'dec-btn-secondary';
            return `<button type="button" class="dec-btn ${styleCls}" data-dec-id="${esc(dec.id)}" data-opt-id="${esc(opt.id)}" data-opt-action="${esc(opt.action || 'send_coordinator')}"${isBusy ? ' disabled' : ''}>${esc(isBusy ? t.decisionWorking : opt.label)}</button>`;
          })
          .join('');
        const customToggleHtml = allowCustomReply
          ? `<button type="button" class="dec-btn dec-btn-custom${isCustomOpen ? ' is-active' : ''}${hasDraft && !isCustomOpen ? ' has-draft' : ''}" data-dec-custom-toggle="${esc(dec.id)}" aria-expanded="${isCustomOpen ? 'true' : 'false'}"${isBusy ? ' disabled' : ''}>${esc(t.decisionCustomBtn)}</button>`
          : '';
        const actionsHtml =
          optBtnsHtml || customToggleHtml
            ? `<div class="decision-actions">${optBtnsHtml}${customToggleHtml}</div>`
            : '';
        const customRowHtml = isCustomOpen
          ? `
            <div class="dec-custom-row" data-dec-custom-box="${esc(dec.id)}">
              <input
                type="text"
                class="dec-custom-input"
                data-dec-custom-input="${esc(dec.id)}"
                value="${esc(draftVal)}"
                maxlength="${maxCustomLen}"
                placeholder="${esc(t.decisionCustomPlaceholder)}"
                title="${esc(t.decisionCustomInputTip)}"
                aria-label="${esc(t.decisionCustomPlaceholder)}"
                autocomplete="off"${isBusy ? ' disabled' : ''}
              />
              <button
                type="button"
                class="dec-btn dec-btn-primary dec-custom-send"
                data-dec-custom-send="${esc(dec.id)}"${isBusy || !hasDraft ? ' disabled' : ''}
              >${esc(isBusy ? t.decisionWorking : t.decisionCustomSendBtn)}</button>
            </div>
          `
          : '';
        return `
          <div class="decision-card${isAuto ? ' is-auto' : ''}${isBusy ? ' is-busy' : ''}${isCustomOpen ? ' is-custom-open' : ''}" data-decision-id="${esc(dec.id)}">
            ${topHtml}
            ${summaryHtml}
            ${actionsHtml}
            ${customRowHtml}
          </div>
        `;
      })
      .join('');

    return `
      <button type="button" class="decisions-hdr" data-action="toggle-decisions" aria-expanded="${collapsed ? 'false' : 'true'}" title="${esc(t.decisionToggleTip)}">
        <span class="dec-dot" aria-hidden="true"></span>
        <span class="decisions-title">${esc(t.decisionsTitle)}</span>
        <span class="decisions-count tabular">${decisions.length}</span>
        <span class="decisions-chev" aria-hidden="true">${ICONS.chevronDown}</span>
      </button>
      <div class="decisions-list">
        ${cardsHtml}
      </div>
    `;
  }

  function focusOrPreviewDecisionThread(threadId) {
    if (!threadId) return;
    let targetCard = null;
    if (!(typeof threadsSectionCollapsed !== 'undefined' && threadsSectionCollapsed)) {
      document.querySelectorAll('.o2-th[data-th-card]').forEach((node) => {
        if (!targetCard && node.dataset.thCard === threadId) targetCard = node;
      });
    }
    if (targetCard) {
      threadOpenState.set(threadId, true);
      targetCard.classList.add('open');
      const foldBtn = targetCard.querySelector('.o2-fold-btn');
      if (foldBtn) foldBtn.setAttribute('aria-expanded', 'true');
      targetCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
      targetCard.classList.remove('dec-highlight');
      void targetCard.offsetWidth;
      targetCard.classList.add('dec-highlight');
      setTimeout(() => {
        targetCard.classList.remove('dec-highlight');
      }, 1900);
      return;
    }
    openThreadDrawer(threadId);
  }

  async function handleDecisionActionTrigger(dec, opt, triggerBtn) {
    if (!dec || !dec.id || pendingDecisionIds.has(dec.id)) return;
    const t = L();
    pendingDecisionIds.add(dec.id);

    const cardEl = triggerBtn?.closest?.('.decision-card');
    if (cardEl) {
      cardEl.classList.add('is-busy');
      cardEl.querySelectorAll('button, input').forEach((el) => {
        el.disabled = true;
      });
    }
    if (triggerBtn && triggerBtn.classList.contains('dec-btn')) {
      triggerBtn.textContent = t.decisionWorking;
    }

    const view = getLocalizedDecisionDisplay(dec);
    const action = opt?.action || 'dismiss';
    const payload = buildScopePayload(
      {
        decisionId: dec.id,
        optionId: opt?.id || '',
        action,
        ...(action === 'dismiss'
          ? { dismissedBy: String(opt?.dismissedBy || '').trim() || 'board_option' }
          : {}),
        threadId: dec.threadId || '',
        autoKind: dec.autoKind || '',
        lastCommit: dec.lastCommit || '',
        message: opt?.message || '',
        label: opt?.label || '',
        title: view.title || dec.title || '',
        summary: view.summary || dec.summary || '',
        coordinatorId: lastSnap?.coordinator?.conversationId || dec.coordinatorId || '',
      },
      { stripUnmatchedHostConv: true },
    );

    try {
      const res = await postApi('/api/decision_action', '/api/decision_action_get', payload, {
        timeoutMs: 0,
        allowGetFallback: false,
      });
      pendingDecisionIds.delete(dec.id);
      if (!res || res.ok === false) {
        if (res?.alreadyResolved || res?.reason === 'already_resolved') {
          expandedCustomDecisionIds.delete(dec.id);
          decisionCustomDrafts.delete(dec.id);
          decisionImeComposingIds.delete(dec.id);
          flashToast(t.decisionAlreadyResolvedToast, 'ok', 2400);
          cachedDecisions = cachedDecisions.filter((x) => x.id !== dec.id);
          renderDecisionsPanel(cachedDecisions, { force: true });
          lastBoardKey = '';
          refreshBoard(true);
          return;
        }
        flashToast(res?.error || t.decisionActionErrToast, 'err', 3600);
        renderDecisionsPanel(cachedDecisions, { force: true });
        return;
      }

      if (res.action === 'archive_thread') {
        showArchiveResultToast(res.archiveResult || { ok: true, archived: true });
      } else if (res.action === 'custom_reply') {
        flashToast(t.decisionCustomSentToast, 'ok', 2800);
      } else if (res.action === 'send_coordinator') {
        flashToast(t.decisionSentCoordToast, 'ok', 2800);
      } else {
        flashToast(t.decisionDismissedToast, 'ok', 2200);
      }

      expandedCustomDecisionIds.delete(dec.id);
      decisionCustomDrafts.delete(dec.id);
      decisionImeComposingIds.delete(dec.id);
      cachedDecisions = cachedDecisions.filter((x) => x.id !== dec.id);
      renderDecisionsPanel(cachedDecisions, { force: true });
      lastBoardKey = '';
      refreshBoard(true);
    } catch (err) {
      pendingDecisionIds.delete(dec.id);
      flashToast(err?.message || t.decisionActionErrToast, 'err', 3600);
      renderDecisionsPanel(cachedDecisions, { force: true });
    }
  }

  async function handleDecisionCustomSubmit(dec, inputEl, sendBtn) {
    if (!dec || !dec.id || pendingDecisionIds.has(dec.id)) return;
    const t = L();
    if (!supportsDecisionCustomReply()) {
      flashToast(t.decisionCustomUnsupportedErr, 'err', 3600);
      return;
    }
    const rawValue = inputEl ? inputEl.value : decisionCustomDrafts.get(dec.id) || '';
    const customMessage = String(rawValue || '').trim();
    if (!customMessage) {
      flashToast(t.decisionCustomEmptyToast, 'err', 2400);
      if (inputEl && typeof inputEl.focus === 'function') inputEl.focus();
      return;
    }
    const maxLen =
      typeof MAX_DECISION_CUSTOM_MESSAGE_LEN === 'number' ? MAX_DECISION_CUSTOM_MESSAGE_LEN : 2000;
    if (customMessage.length > maxLen) {
      decisionCustomDrafts.set(dec.id, rawValue);
      flashToast(t.decisionCustomTooLongToast(maxLen), 'err', 3200);
      if (inputEl && typeof inputEl.focus === 'function') inputEl.focus();
      return;
    }

    decisionCustomDrafts.set(dec.id, rawValue);
    pendingDecisionIds.add(dec.id);

    const cardEl = (sendBtn || inputEl)?.closest?.('.decision-card');
    if (cardEl) {
      cardEl.classList.add('is-busy');
      cardEl.querySelectorAll('button, input').forEach((el) => {
        el.disabled = true;
      });
    }
    if (sendBtn) {
      sendBtn.textContent = t.decisionWorking;
    }

    const view = getLocalizedDecisionDisplay(dec);
    const payload = buildScopePayload(
      {
        decisionId: dec.id,
        action: 'custom_reply',
        customMessage,
        threadId: dec.threadId || '',
        autoKind: dec.autoKind || '',
        lastCommit: dec.lastCommit || '',
        title: view.title || dec.title || '',
        summary: view.summary || dec.summary || '',
        coordinatorId: lastSnap?.coordinator?.conversationId || dec.coordinatorId || '',
      },
      { stripUnmatchedHostConv: true },
    );

    try {
      const res = await postApi('/api/decision_action', '/api/decision_action_get', payload, {
        timeoutMs: 0,
        allowGetFallback: false,
      });
      pendingDecisionIds.delete(dec.id);
      if (res && res.ok === false && (res.alreadyResolved || res.reason === 'already_resolved')) {
        expandedCustomDecisionIds.delete(dec.id);
        decisionCustomDrafts.delete(dec.id);
        decisionImeComposingIds.delete(dec.id);
        flashToast(t.decisionAlreadyResolvedToast, 'ok', 2400);
        cachedDecisions = cachedDecisions.filter((x) => x.id !== dec.id);
        renderDecisionsPanel(cachedDecisions, { force: true });
        lastBoardKey = '';
        refreshBoard(true);
        return;
      }
      if (!res || res.ok === false || res.action !== 'custom_reply') {
        const errMsg =
          res?.error ||
          (res && res.ok !== false && res.action !== 'custom_reply'
            ? t.decisionCustomUnsupportedErr
            : t.decisionActionErrToast);
        flashToast(errMsg, 'err', 3600);
        renderDecisionsPanel(cachedDecisions, { force: true, focusDecisionId: dec.id });
        return;
      }

      expandedCustomDecisionIds.delete(dec.id);
      decisionCustomDrafts.delete(dec.id);
      decisionImeComposingIds.delete(dec.id);
      flashToast(t.decisionCustomSentToast, 'ok', 2800);
      cachedDecisions = cachedDecisions.filter((x) => x.id !== dec.id);
      renderDecisionsPanel(cachedDecisions, { force: true });
      lastBoardKey = '';
      refreshBoard(true);
    } catch (err) {
      pendingDecisionIds.delete(dec.id);
      flashToast(err?.message || t.decisionActionErrToast, 'err', 3600);
      renderDecisionsPanel(cachedDecisions, { force: true, focusDecisionId: dec.id });
    }
  }

  function renderDecisionsPanel(
    decisions,
    { force = false, focusDecisionId = '', focusToggleDecisionId = '' } = {},
  ) {
    if (!elDecisionsPanel) return;
    const list = Array.isArray(decisions) ? decisions : [];

    // Sync any live input values into decisionCustomDrafts before evaluating DOM updates
    elDecisionsPanel.querySelectorAll('input[data-dec-custom-input]').forEach((inp) => {
      const did = inp.dataset.decCustomInput;
      if (did) decisionCustomDrafts.set(did, inp.value);
    });

    const activeEl = document.activeElement;
    let activeInputState = null;
    if (
      activeEl &&
      elDecisionsPanel.contains(activeEl) &&
      activeEl.classList?.contains('dec-custom-input') &&
      activeEl.dataset?.decCustomInput
    ) {
      activeInputState = {
        decisionId: activeEl.dataset.decCustomInput,
        selectionStart: typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null,
        selectionEnd: typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null,
        scrollLeft: typeof activeEl.scrollLeft === 'number' ? activeEl.scrollLeft : 0,
      };
    }

    cachedDecisions = list;
    if (!list.length) {
      expandedCustomDecisionIds.clear();
      decisionCustomDrafts.clear();
      decisionImeComposingIds.clear();
      deferredDecisionsList = null;
      lastDecisionsRenderKey = '';
      elDecisionsPanel.hidden = true;
      elDecisionsPanel.classList.remove('collapsed');
      elDecisionsPanel.innerHTML = '';
      return;
    }

    const validIds = new Set(list.map((d) => d && d.id).filter(Boolean));
    if (
      !force &&
      activeInputState &&
      decisionImeComposingIds.has(activeInputState.decisionId) &&
      validIds.has(activeInputState.decisionId)
    ) {
      deferredDecisionsList = list;
      return;
    }

    for (const id of [...expandedCustomDecisionIds]) {
      if (!validIds.has(id) && !pendingDecisionIds.has(id)) expandedCustomDecisionIds.delete(id);
    }
    for (const id of [...decisionCustomDrafts.keys()]) {
      if (!validIds.has(id) && !pendingDecisionIds.has(id)) decisionCustomDrafts.delete(id);
    }
    for (const id of [...decisionImeComposingIds]) {
      if (!validIds.has(id)) decisionImeComposingIds.delete(id);
    }

    const allowCustomReply = supportsDecisionCustomReply();
    const decisionsKey = JSON.stringify({
      locale: curLocale,
      collapsed: decisionsPanelCollapsed,
      allowCustomReply,
      busy: [...pendingDecisionIds].sort(),
      expanded: [...expandedCustomDecisionIds].sort(),
      list,
    });
    if (
      !force &&
      !focusDecisionId &&
      !focusToggleDecisionId &&
      decisionsKey === lastDecisionsRenderKey &&
      elDecisionsPanel.childElementCount > 0
    ) {
      return;
    }
    lastDecisionsRenderKey = decisionsKey;
    deferredDecisionsList = null;

    elDecisionsPanel.hidden = false;
    elDecisionsPanel.classList.toggle('collapsed', decisionsPanelCollapsed);
    elDecisionsPanel.innerHTML = renderDecisionsPanelHtml(list, {
      collapsed: decisionsPanelCollapsed,
      busyIds: pendingDecisionIds,
      expandedIds: expandedCustomDecisionIds,
      drafts: decisionCustomDrafts,
      customReplyEnabled: allowCustomReply,
    });

    const toggleBtn = elDecisionsPanel.querySelector('button[data-action="toggle-decisions"]');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        decisionsPanelCollapsed = !decisionsPanelCollapsed;
        elDecisionsPanel.classList.toggle('collapsed', decisionsPanelCollapsed);
        toggleBtn.setAttribute('aria-expanded', decisionsPanelCollapsed ? 'false' : 'true');
        lastDecisionsRenderKey = '';
      });
    }

    elDecisionsPanel.querySelectorAll('button[data-dec-thread]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        focusOrPreviewDecisionThread(btn.dataset.decThread);
      });
    });

    elDecisionsPanel.querySelectorAll('button[data-dec-dismiss]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const did = btn.dataset.decDismiss;
        const dec = cachedDecisions.find((x) => x.id === did);
        if (dec) {
          handleDecisionActionTrigger(
            dec,
            {
              id: 'dismiss',
              action: 'dismiss',
              label: L().decisionDismissBtn,
              dismissedBy: 'board_dismiss_btn',
            },
            btn,
          );
        }
      });
    });

    elDecisionsPanel.querySelectorAll('button[data-dec-id][data-opt-id]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const did = btn.dataset.decId;
        const oid = btn.dataset.optId;
        const dec = cachedDecisions.find((x) => x.id === did);
        if (!dec) return;
        const view = getLocalizedDecisionDisplay(dec);
        const opt = (view.options || []).find((o) => o.id === oid) || {
          id: oid,
          action: btn.dataset.optAction || 'send_coordinator',
          label: btn.textContent || '',
        };
        handleDecisionActionTrigger(dec, opt, btn);
      });
    });

    elDecisionsPanel.querySelectorAll('button[data-dec-custom-toggle]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const did = btn.dataset.decCustomToggle;
        if (!did || pendingDecisionIds.has(did)) return;
        if (expandedCustomDecisionIds.has(did)) {
          expandedCustomDecisionIds.delete(did);
          decisionImeComposingIds.delete(did);
          renderDecisionsPanel(cachedDecisions, { force: true, focusToggleDecisionId: did });
        } else {
          expandedCustomDecisionIds.add(did);
          renderDecisionsPanel(cachedDecisions, { force: true, focusDecisionId: did });
        }
      });
    });

    elDecisionsPanel.querySelectorAll('input[data-dec-custom-input]').forEach((inputEl) => {
      const did = inputEl.dataset.decCustomInput;
      const boxEl = inputEl.closest('.dec-custom-row');
      const sendBtn = boxEl ? boxEl.querySelector('button[data-dec-custom-send]') : null;

      inputEl.addEventListener('input', () => {
        if (!did) return;
        decisionCustomDrafts.set(did, inputEl.value);
        if (sendBtn) {
          sendBtn.disabled = pendingDecisionIds.has(did) || !inputEl.value.trim();
        }
      });

      inputEl.addEventListener('compositionstart', () => {
        if (did) decisionImeComposingIds.add(did);
      });

      inputEl.addEventListener('compositionend', () => {
        if (did) {
          decisionImeComposingIds.delete(did);
          decisionCustomDrafts.set(did, inputEl.value);
          if (sendBtn) {
            sendBtn.disabled = pendingDecisionIds.has(did) || !inputEl.value.trim();
          }
        }
        if (deferredDecisionsList) {
          const pendingList = deferredDecisionsList;
          deferredDecisionsList = null;
          renderDecisionsPanel(pendingList);
        }
      });

      inputEl.addEventListener('keydown', (e) => {
        const composing = Boolean(
          e.isComposing || e.keyCode === 229 || (did && decisionImeComposingIds.has(did)),
        );
        if (e.key === 'Enter' && !e.shiftKey && !composing) {
          e.preventDefault();
          e.stopPropagation();
          const dec = cachedDecisions.find((x) => x.id === did);
          if (dec) handleDecisionCustomSubmit(dec, inputEl, sendBtn);
          return;
        }
        if (e.key === 'Escape' && !composing) {
          e.preventDefault();
          e.stopPropagation();
          if (did) {
            decisionCustomDrafts.set(did, inputEl.value);
            expandedCustomDecisionIds.delete(did);
            decisionImeComposingIds.delete(did);
            renderDecisionsPanel(cachedDecisions, { force: true, focusToggleDecisionId: did });
          }
        }
      });
    });

    elDecisionsPanel.querySelectorAll('button[data-dec-custom-send]').forEach((sendBtn) => {
      sendBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const did = sendBtn.dataset.decCustomSend;
        const dec = cachedDecisions.find((x) => x.id === did);
        const boxEl = sendBtn.closest('.dec-custom-row');
        const inputEl = boxEl ? boxEl.querySelector('input[data-dec-custom-input]') : null;
        if (dec) handleDecisionCustomSubmit(dec, inputEl, sendBtn);
      });
    });

    // Restore focus / caret position on active custom input or newly toggled control
    const targetInputId = focusDecisionId || activeInputState?.decisionId || '';
    if (targetInputId) {
      const targetInput = [...elDecisionsPanel.querySelectorAll('input[data-dec-custom-input]')].find(
        (el) => el.dataset.decCustomInput === targetInputId,
      );
      if (targetInput && !targetInput.disabled) {
        try {
          targetInput.focus({ preventScroll: true });
        } catch {
          targetInput.focus();
        }
        if (focusDecisionId) {
          const len = targetInput.value.length;
          try {
            targetInput.setSelectionRange(len, len);
          } catch {}
        } else if (activeInputState && activeInputState.decisionId === targetInputId) {
          if (activeInputState.selectionStart !== null && activeInputState.selectionEnd !== null) {
            try {
              targetInput.setSelectionRange(
                activeInputState.selectionStart,
                activeInputState.selectionEnd,
              );
            } catch {}
          }
          targetInput.scrollLeft = activeInputState.scrollLeft;
        }
      }
    } else if (focusToggleDecisionId) {
      const targetToggle = [
        ...elDecisionsPanel.querySelectorAll('button[data-dec-custom-toggle]'),
      ].find((el) => el.dataset.decCustomToggle === focusToggleDecisionId);
      if (targetToggle && !targetToggle.disabled) {
        try {
          targetToggle.focus({ preventScroll: true });
        } catch {
          targetToggle.focus();
        }
      }
    }
  }

  function renderO2ThreadCard(th, decisionThreadIds = null) {
    const t = L();
    const isWorking = th.bucket === 'working';
    const isWaiting = th.bucket === 'waiting';
    const isErrorState =
      !th.archived &&
      !isWorking &&
      (th.waitingReason === 'error' || (Boolean(th.codex?.abnormalExit) && !th.canceledAt));
    const stateCls = isWorking
      ? 'running'
      : isErrorState
        ? 'error'
        : isWaiting
          ? 'waiting'
          : 'done';
    const isOpen = isThreadCardOpen(th);
    const activeWorkerId = getActiveMainWorkerConvId();
    const isActiveMain = Boolean(
      activeWorkerId && th.conversationId && th.conversationId === activeWorkerId,
    );
    const hasPendingDecision = Boolean(
      decisionThreadIds &&
        typeof decisionThreadIds.has === 'function' &&
        decisionThreadIds.has(th.threadId),
    );

    const statusWord = isWorking
      ? t.stRunning
      : isErrorState
        ? t.stError
        : isWaiting
          ? th.waitingReason === 'confirm'
            ? t.stConfirm
            : t.stReview
          : t.stReady;

    const sp = th.stepsProgress;
    const relTs = String(th.updatedAt || th.createdAt || '').trim();
    const ago = relTime(relTs);
    const mbarHtml = renderSegmentedMbar(th, isWorking);
    const rawLocalId = String(th.localId || th.displayId || '').trim();
    const displayId = /^thr-\d+$/i.test(rawLocalId)
      ? rawLocalId.toLowerCase()
      : th.threadId && !/^pt-[a-f0-9]+-/i.test(String(th.threadId))
        ? String(th.threadId)
        : Number(th.projectSeq) > 0
          ? `thr-${String(Number(th.projectSeq)).padStart(3, '0')}`
          : rawLocalId || String(th.threadId || '');
    const cardTitleTip = displayId ? `[${displayId}] ${th.title || ''}` : th.displayTitle || th.title;
    const o2TidHtml = displayId
      ? `<span class="o2-tid" title="${esc(displayId)}" data-thread-id="${esc(th.threadId || '')}">${esc(displayId)}</span>`
      : '';
    const isCodex =
      typeof isCodexThread === 'function'
        ? isCodexThread(th)
        : String(th?.engine || '').trim().toLowerCase() === 'codex' ||
          String(th?.conversationId || '').startsWith('codex:');
    const canOpenInMain =
      typeof canOpenThreadInMain === 'function'
        ? canOpenThreadInMain(th)
        : Boolean(th?.conversationId) &&
          (th?.engineCapabilities && typeof th.engineCapabilities.openInMain === 'boolean'
            ? th.engineCapabilities.openInMain
            : !isCodex);
    const engineBadgeHtml = isCodex
      ? `<span class="o2-engine-badge" title="${esc(t.fEngineCodex)}">${esc(t.codexBadgeLabel)}</span>`
      : '';
    let rightMetaHtml = '';
    if (sp && sp.total > 0) {
      rightMetaHtml = `${mbarHtml}<span>${sp.done}/${sp.total}</span>${engineBadgeHtml}${o2TidHtml}`;
    } else {
      rightMetaHtml = `${engineBadgeHtml}${o2TidHtml}${
        ago
          ? `<span class="o2-time" data-rel-ts="${esc(relTs)}" data-rel-fmt="short">${esc(ago)}</span>`
          : ''
      }`;
    }

    const goalLine = cleanGoalSnippet(th);
    const sub = computeInlineSubtitle(th);
    const subHtml =
      typeof renderInlineSubtitleHtml === 'function'
        ? renderInlineSubtitleHtml(th)
        : `<span class="sub-frag"><span class="sub-frag-text">${esc(sub)}</span></span>`;
    let nowHtml = '';
    if (isWorking) {
      nowHtml = `<div class="o2-thn"><span>${esc(t.nowLabel)}</span><span class="o2-thn-val animate-shimmer-text" aria-label="${esc(sub)}">${subHtml}</span></div>`;
    } else if (isWaiting || isErrorState) {
      nowHtml = `<div class="o2-thn${isErrorState ? ' is-err' : ''}"><span>${esc(t.waitLabel)}</span><span class="o2-thn-val" aria-label="${esc(sub)}">${subHtml}</span></div>`;
    } else if (
      th.branch ||
      th.pushedToCoordinatorAt ||
      th.notifiedCoordinatorAt ||
      th.git?.aheadCount > 0 ||
      th.git?.dirtyCount > 0
    ) {
      nowHtml = `<div class="o2-thn"><span>${esc(t.statusLabel)}</span><span class="o2-thn-val" aria-label="${esc(sub)}">${subHtml}</span></div>`;
    }

    const steps = Array.isArray(th.stepsList) ? th.stepsList : [];
    const tasksHtml = steps.length
      ? `<ul class="o2-tasks">${steps
          .map((st) => {
            const isDone = st.status === 'done' || st.status === 'skipped';
            const tiCls = isDone
              ? 'done'
              : st.status === 'in_progress'
                ? 'running'
                : st.status === 'failed'
                  ? 'blocked'
                  : 'queued';
            const checkSvg = isDone
              ? '<svg viewBox="0 0 16 16"><polyline points="3.5 8.5 6.5 11.5 12.5 4.5"/></svg>'
              : '';
            return `<li class="${isDone ? 'done' : ''}"><span class="o2-ti ${tiCls}">${checkSvg}</span><span class="o2-tt">${esc(st.title)}</span></li>`;
          })
          .join('')}</ul>`
      : '';

    const actions = [
      `<button type="button" class="row-act act-primary" data-action="preview" data-id="${esc(th.threadId)}">${esc(t.actPreview)}</button>`,
    ];
    if (canOpenInMain) {
      actions.push(
        `<button type="button" class="row-act" data-action="popout" data-id="${esc(th.threadId)}" title="${esc(t.popoutTip)}">${esc(t.actPopoutMain)}</button>`,
      );
    }
    if (isWaiting && !isErrorState) {
      actions.push(
        `<button type="button" class="row-act act-mark-read" data-action="mark-read" data-id="${esc(th.threadId)}" title="${esc(t.actMarkReadTip)}">${ICONS.check}</button>`,
      );
    }
    actions.push(
      `<button type="button" class="row-act" data-action="sync-th" data-id="${esc(th.threadId)}" title="${esc(t.syncTip)}">${esc(t.syncCoord)}</button>`,
    );
    if (th.worktreePath) {
      actions.push(
        `<button type="button" class="row-act" data-action="copy-wt" data-wt="${esc(th.worktreePath)}">${esc(t.actFolder)}</button>`,
      );
    }
    actions.push(
      `<button type="button" class="row-act" data-action="archive" data-id="${esc(th.threadId)}" data-wt="${th.worktreePath ? '1' : '0'}">${esc(t.actArchive)}</button>`,
    );

    const rawCardModelRef = th.modelDisplayName || th.resolvedModel || th.model;
    const modelLabel =
      (!th.modelDisplayName &&
      typeof resolveSettingsModelDisplay === 'function' &&
      /^MODEL_PLACEHOLDER_/i.test(String(rawCardModelRef || '').trim())
        ? resolveSettingsModelDisplay(th.modelEnum || rawCardModelRef)
        : '') || formatModelDisplay(th.modelDisplayName || th.resolvedModel || th.model);
    const modelChip = `<span class="o2-wchips"><span class="o2-wchip" title="${esc(modelLabel)}">${esc(modelLabel)}</span></span>`;
    const usageHtml = renderThreadUsageRow(th);
    const wdInfo = !th.archived && th.watchdog && typeof th.watchdog === 'object' ? th.watchdog : null;
    const isStalled = Boolean(wdInfo?.stalled);
    const isSnoozed = Boolean(!isStalled && wdInfo?.snoozed && wdInfo?.snoozedUntil);
    const allowWdActions =
      typeof serverCapabilities !== 'undefined' && serverCapabilities.has('watchdog_patrol');
    const isWdBusy = Boolean(
      typeof wdBusyThreadIds !== 'undefined' &&
        typeof wdBusyThreadIds.has === 'function' &&
        wdBusyThreadIds.has(th.threadId),
    );
    const fmtWdDur = (ms) => {
      const sec = Math.max(1, Math.round((Number(ms) || 0) / 1000));
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      return typeof t.fmtDuration === 'function' ? t.fmtDuration(m, s) : `${m}m`;
    };
    const stallBadgeHtml = isStalled
      ? `<span class="o2-stall-badge">${esc(t.wdStalledBadge || 'Possibly stalled')}</span>`
      : isSnoozed
        ? `<span class="o2-snooze-badge">${esc(t.wdSnoozedBadge || 'Snoozed')}</span>`
        : '';
    let stallBarHtml = '';
    if (isStalled) {
      const durText = fmtWdDur(wdInfo.stalledDurationMs || 0);
      const detailText =
        typeof t.wdStallDetail === 'function'
          ? t.wdStallDetail(durText, Boolean(wdInfo.pendingDelivery))
          : durText;
      const snoozeMin =
        (typeof lastSnap !== 'undefined' && Number(lastSnap?.watchdog?.defaultSnoozeMin)) || 30;
      const wdActsHtml = allowWdActions
        ? `<div class="o2-stall-acts">
            <button type="button" class="row-act act-wd-wake" data-action="wd-wake" data-id="${esc(th.threadId)}"${isWdBusy ? ' disabled' : ''}>${esc(isWdBusy ? t.wdWakingBtn || 'Checking…' : t.wdWakeBtn || 'Inspect Now')}</button>
            <button type="button" class="row-act" data-action="wd-snooze" data-id="${esc(th.threadId)}"${isWdBusy ? ' disabled' : ''}>${esc(typeof t.wdSnoozeBtn === 'function' ? t.wdSnoozeBtn(snoozeMin) : `Snooze ${snoozeMin}m`)}</button>
          </div>`
        : '';
      stallBarHtml = `<div class="o2-th-stall"><span class="o2-stall-text">${esc(detailText)}</span>${wdActsHtml}</div>`;
    } else if (isSnoozed) {
      const remMs = Math.max(60_000, Date.parse(wdInfo.snoozedUntil) - Date.now());
      const remText = fmtWdDur(remMs);
      const snoozeText =
        typeof t.wdSnoozeDetail === 'function' ? t.wdSnoozeDetail(remText) : remText;
      const resumeHtml = allowWdActions
        ? `<div class="o2-stall-acts">
            <button type="button" class="row-act" data-action="wd-unsnooze" data-id="${esc(th.threadId)}"${isWdBusy ? ' disabled' : ''}>${esc(t.wdUnsnoozeBtn || 'Resume')}</button>
          </div>`
        : '';
      stallBarHtml = `<div class="o2-th-stall is-snoozed"><span class="o2-stall-text">${esc(snoozeText)}</span>${resumeHtml}</div>`;
    }
    const decisionBadgeHtml = hasPendingDecision
      ? `<span class="o2-dec-badge">${esc(t.decisionBadge)}</span>`
      : '';
    const errBadgeHtml = isErrorState
      ? `<span class="o2-err-badge">${esc(t.errBadgeLabel || 'Failed')}</span>`
      : '';
    const dotCls = isStalled ? 'stalled' : stateCls;
    const cardCls = `o2-th ${stateCls}${isStalled ? ' stalled' : ''}${isOpen ? ' open' : ''}${isActiveMain ? ' active-main' : ''}${hasPendingDecision ? ' has-decision' : ''}`;

    return `
      <div class="${cardCls}" data-th-card="${esc(th.threadId)}">
        <div class="o2-thh">
          <span class="o2-thd ${dotCls}" aria-hidden="true"></span>
          <button type="button" class="o2-tht" data-action="open-primary" data-id="${esc(th.threadId)}" title="${esc(cardTitleTip)}">
            <b>${esc(th.title)}</b>
            <em>${esc(statusWord)}</em>
            ${errBadgeHtml}
            ${stallBadgeHtml}
            ${decisionBadgeHtml}
          </button>
          <span class="o2-thc">${rightMetaHtml}</span>
          <button type="button" class="o2-fold-btn" data-action="fold-th" data-id="${esc(th.threadId)}" aria-expanded="${isOpen ? 'true' : 'false'}" title="${esc(t.foldTip)}">
            <span class="o2-chev">${ICONS.chevronRight}</span>
          </button>
        </div>
        ${goalLine ? `<div class="o2-thg" data-action="open-primary" data-id="${esc(th.threadId)}">${esc(goalLine)}</div>` : ''}
        ${nowHtml}
        ${stallBarHtml}
        ${tasksHtml}
        ${usageHtml}
        <div class="o2-th-actions">
          ${actions.join('')}
          <span class="spacer"></span>
          ${modelChip}
        </div>
      </div>
    `;
  }

  function renderO2ThreadsSection(
    waiting,
    working,
    idle,
    active,
    decisionThreadIds = null,
    opts = {},
  ) {
    if (!active.length) return opts?.metaOnly ? null : '';
    const t = L();

    const buildOrderedCardsHtml = () => {
      const ordered =
        sortMode === 'recent'
          ? [...active].sort((a, b) =>
              String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)),
            )
          : [...waiting, ...working, ...idle];
      return ordered.map((th) => renderO2ThreadCard(th, decisionThreadIds)).join('');
    };

    if (opts?.cardsOnly) {
      return buildOrderedCardsHtml();
    }

    const effectiveSnap =
      opts?.snap && typeof opts.snap === 'object'
        ? opts.snap
        : typeof lastSnap !== 'undefined'
          ? lastSnap
          : null;
    const archivable =
      typeof getArchivableWorktreeThreads === 'function'
        ? getArchivableWorktreeThreads(active, effectiveSnap)
        : [];
    const readyCount = archivable.length;
    const hasCap =
      typeof opts?.batchArchiveCapable === 'boolean'
        ? opts.batchArchiveCapable
        : typeof supportsBatchArchiveWorktrees === 'function' && supportsBatchArchiveWorktrees();
    const hasCoord =
      typeof opts?.hasCoordinator === 'boolean'
        ? opts.hasCoordinator
        : Boolean(effectiveSnap?.coordinator?.conversationId);
    const canClick = hasCap && hasCoord && readyCount > 0;
    const readyIdsText = archivable
      .map((th) => (typeof resolveThreadDisplayId === 'function' ? resolveThreadDisplayId(th) : th.localId || th.threadId))
      .filter(Boolean)
      .join(', ');
    const btnLabel =
      readyCount > 0
        ? typeof t.batchArchiveBtnCount === 'function'
          ? t.batchArchiveBtnCount(readyCount)
          : `${readyCount}`
        : t.batchArchiveBtnEmpty || '';
    const btnTitle = !hasCap
      ? t.batchArchiveUnsupportedTip || ''
      : !hasCoord
        ? t.batchArchiveNoCoordTip || ''
        : readyCount > 0
          ? typeof t.batchArchiveReadyTip === 'function'
            ? t.batchArchiveReadyTip(readyCount, readyIdsText)
            : ''
          : t.batchArchiveEmptyTip || '';
    const btnCls = [
      'o2-batch-archive-btn',
      canClick ? 'has-ready' : '',
      !hasCap ? 'is-unsupported' : !hasCoord ? 'is-no-coord' : '',
    ]
      .filter(Boolean)
      .join(' ');

    const isCollapsed =
      typeof threadsSectionCollapsed !== 'undefined' && Boolean(threadsSectionCollapsed);
    const toggleTip = t.threadsToggleTip || t.secThreads;
    const toggleAriaLabel =
      typeof t.threadsToggleAria === 'function'
        ? t.threadsToggleAria(active.length)
        : `${t.secThreads} (${active.length})`;

    if (opts?.metaOnly) {
      return {
        secThreads: t.secThreads,
        count: active.length,
        isCollapsed,
        toggleTip,
        toggleAriaLabel,
        btnLabel,
        btnTitle,
        btnCls,
        canClick,
      };
    }

    const bodyCardsHtml = isCollapsed ? '' : buildOrderedCardsHtml();

    return `
      <section id="o2-threads-section" class="o2-threads${isCollapsed ? ' collapsed' : ''}">
        <div class="o2-h">
          <h3 class="o2-h-title">
            <button type="button" id="btn-threads-toggle" class="o2-h-toggle" data-action="toggle-threads-section" aria-expanded="${isCollapsed ? 'false' : 'true'}" aria-controls="o2-threads-list" title="${esc(toggleTip)}" aria-label="${esc(toggleAriaLabel)}">
              <span class="o2-h-chev" aria-hidden="true">${ICONS.chevronRight || ''}</span>
              <span class="o2-h-text">${esc(t.secThreads)}</span>
              <em class="tabular">${active.length}</em>
            </button>
          </h3>
          <button type="button" id="btn-batch-archive-worktrees" class="${btnCls}" data-action="batch-archive-worktrees" title="${esc(btnTitle)}" aria-label="${esc(btnTitle)}"${canClick ? '' : ' disabled'}>
            <span class="o2-batch-archive-lbl">${esc(btnLabel)}</span>
          </button>
        </div>
        <div id="o2-threads-list" class="o2-threads-list"${isCollapsed ? ' hidden' : ''}>
          ${bodyCardsHtml}
        </div>
      </section>
    `;
  }

  function syncO2ThreadsHeaderInPlace(cardsEl, active, decisionThreadIds, snap) {
    if (!cardsEl || typeof cardsEl.querySelector !== 'function' || !active?.length) return;
    const meta = renderO2ThreadsSection([], [], [], active, decisionThreadIds, {
      snap,
      metaOnly: true,
    });
    if (!meta) return;
    const toggleBtn = cardsEl.querySelector('#btn-threads-toggle');
    if (toggleBtn) {
      toggleBtn.title = meta.toggleTip;
      toggleBtn.setAttribute?.('aria-label', meta.toggleAriaLabel);
      toggleBtn.setAttribute?.('aria-expanded', meta.isCollapsed ? 'false' : 'true');
      const textEl = toggleBtn.querySelector?.('.o2-h-text');
      if (textEl) textEl.textContent = meta.secThreads;
      const countEl = toggleBtn.querySelector?.('em');
      if (countEl) countEl.textContent = String(meta.count);
    }
    const batchBtn = cardsEl.querySelector('#btn-batch-archive-worktrees');
    if (batchBtn) {
      batchBtn.className = meta.btnCls;
      batchBtn.disabled = !meta.canClick;
      batchBtn.title = meta.btnTitle;
      batchBtn.setAttribute?.('aria-label', meta.btnTitle);
      const lblEl = batchBtn.querySelector?.('.o2-batch-archive-lbl');
      if (lblEl) lblEl.textContent = meta.btnLabel;
    }
  }

  function resetExternalCodexState({ closePreview = true } = {}) {
    externalCodexReqSeq += 1;
    if (externalCodexAbortController) {
      try {
        externalCodexAbortController.abort();
      } catch {
        // Ignore abort error
      }
      externalCodexAbortController = null;
    }
    externalCodexExpanded = false;
    externalCodexLoading = false;
    externalCodexLoaded = false;
    externalCodexError = '';
    externalCodexSessions = [];
    externalCodexScopeKey = '';
    if (typeof externalCodexView !== 'undefined') externalCodexView = 'active';
    if (typeof externalCodexArchivedSessions !== 'undefined') externalCodexArchivedSessions = [];
    if (typeof externalCodexArchivedLoaded !== 'undefined') externalCodexArchivedLoaded = false;
    if (typeof externalCodexArchivedLoading !== 'undefined') externalCodexArchivedLoading = false;
    if (typeof externalCodexArchivedError !== 'undefined') externalCodexArchivedError = '';
    if (typeof externalCodexActiveCount !== 'undefined') externalCodexActiveCount = 0;
    if (typeof externalCodexArchivedCount !== 'undefined') externalCodexArchivedCount = 0;
    if (typeof externalCodexArchivedVisibleLimit !== 'undefined') {
      externalCodexArchivedVisibleLimit =
        typeof EXTERNAL_CODEX_PAGE_SIZE === 'number' ? EXTERNAL_CODEX_PAGE_SIZE : 40;
    }
    if (typeof externalCodexArchiveMutationInFlight !== 'undefined') {
      externalCodexArchiveMutationInFlight = false;
    }
    if (typeof externalCodexMutationToken === 'number') {
      externalCodexMutationToken += 1;
    }
    if (typeof externalCodexBusySessionIds !== 'undefined') {
      externalCodexBusySessionIds.clear();
    }
    if (typeof openExternalCodexStamp !== 'undefined') openExternalCodexStamp = '';
    lastExternalCodexRenderKey = '';
    if (typeof externalCodexVisibleLimit !== 'undefined') {
      externalCodexVisibleLimit =
        typeof EXTERNAL_CODEX_PAGE_SIZE === 'number' ? EXTERNAL_CODEX_PAGE_SIZE : 40;
    }
    if (typeof externalCodexRefreshLastAt !== 'undefined') externalCodexRefreshLastAt = 0;
    if (typeof externalCodexInFlightPromise !== 'undefined') externalCodexInFlightPromise = null;
    if (typeof externalCodexInFlightForce !== 'undefined') externalCodexInFlightForce = false;
    if (typeof externalCodexInFlightIncludeArchived !== 'undefined') {
      externalCodexInFlightIncludeArchived = false;
    }
    if (typeof externalCodexInFlightScopeKey !== 'undefined') externalCodexInFlightScopeKey = '';
    if (typeof externalCodexInFlightEpoch !== 'undefined') externalCodexInFlightEpoch = -1;
    if (typeof lastExternalCodexHeaderKey !== 'undefined') lastExternalCodexHeaderKey = '';
    if (typeof lastExternalCodexListKey !== 'undefined') lastExternalCodexListKey = '';
    if (closePreview && typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId) {
      if (typeof closeThreadDrawer === 'function') {
        closeThreadDrawer({ refresh: false });
      }
    }
    if (typeof renderExternalCodexSection === 'function') {
      renderExternalCodexSection(typeof lastSnap !== 'undefined' ? lastSnap : null);
    }
  }

  function renderExternalCodexCard(sess, opts = {}) {
    const t = L();
    const canArchive =
      typeof supportsExternalCodexArchive === 'function' && supportsExternalCodexArchive();
    const rawSid = String(sess?.sessionId || '').trim();
    const sid = (
      typeof SAFE_CODEX_SESSION_ID_RE !== 'undefined'
        ? SAFE_CODEX_SESSION_ID_RE
        : /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/
    ).test(rawSid)
      ? rawSid
      : '';
    const shortSid = sid ? sid.slice(0, 8) : '';
    const titleText = String(sess?.title || shortSid || 'Codex').trim();
    const isWt = String(sess?.matchedVia || '') === 'worktree';
    const originLabel = isWt ? t.extCodexOriginWorktree : t.extCodexOriginRepo;
    const isArchived = Boolean(sess?.archived || opts?.view === 'archived');
    const isMissingOnDisk = Boolean(sess?.missingOnDisk);
    const sidLower = sid.toLowerCase();
    const isBusy = Boolean(
      (typeof externalCodexArchiveMutationInFlight !== 'undefined' &&
        externalCodexArchiveMutationInFlight) ||
        (typeof externalCodexBusySessionIds !== 'undefined' &&
          sidLower &&
          externalCodexBusySessionIds.has(sidLower)),
    );
    const relTs = String(sess?.updatedAt || sess?.createdAt || sess?.archivedAt || '').trim();
    const ago = relTime(relTs);
    const branchHtml = sess?.branch
      ? `<span class="ext-codex-branch-pill" title="${esc(sess.branch)}">${ICONS.branch}<span>${esc(sess.branch)}</span></span>`
      : '';
    const modelHtml = sess?.model
      ? `<span class="o2-wchip" title="${esc(sess.model)}">${esc(formatModelDisplay(sess.model))}</span>`
      : '';
    const resumeTip =
      typeof t.codexResumeBtnTip === 'function'
        ? t.codexResumeBtnTip(sid)
        : sid
          ? `codex resume ${sid}`
          : '';
    const rawCwdText = String(sess?.cwd || '').trim();
    // eslint-disable-next-line no-control-regex
    const cwdText = /[\r\n\x00-\x1f\x7f]/.test(rawCwdText) ? '' : rawCwdText;
    const cwdHtml = cwdText
      ? `<span class="ext-codex-cwd" title="${esc(cwdText)}">${esc(cwdText)}</span>`
      : '';
    const archivedBadgeHtml = isArchived
      ? `<span class="ext-archived-badge">${esc(t.extCodexArchivedBadge || 'Archived')}</span>`
      : '';
    const missingBadgeHtml = isMissingOnDisk
      ? `<span class="ext-missing-badge" title="${esc(t.extCodexMissingOnDiskTip || '')}">${esc(t.extCodexMissingOnDiskBadge || 'Log missing')}</span>`
      : '';
    const archiveActionHtml =
      canArchive && sid
        ? isArchived
          ? `<button type="button" class="row-act act-ext-unarchive" data-action="ext-unarchive" data-sid="${esc(sid)}" title="${esc(t.extCodexUnarchiveBtnTip || '')}"${isBusy ? ' disabled' : ''}>${esc(t.extCodexUnarchiveBtn || 'Restore')}</button>`
          : `<button type="button" class="row-act act-ext-archive" data-action="ext-archive" data-sid="${esc(sid)}" title="${esc(t.extCodexArchiveBtnTip || '')}"${isBusy ? ' disabled' : ''}>${esc(t.extCodexArchiveBtn || 'Archive')}</button>`
        : '';
    const previewDisabledAttr = isMissingOnDisk
      ? ` disabled title="${esc(t.extCodexMissingOnDiskTip || '')}"`
      : '';

    return `
      <div class="ext-codex-card${isArchived ? ' is-archived' : ''}" data-ext-sid="${esc(sid)}">
        <div class="ext-codex-card-top">
          <button type="button" class="ext-codex-card-title-btn" data-action="ext-preview" data-sid="${esc(sid)}" title="${esc(isMissingOnDisk ? (t.extCodexMissingOnDiskTip || titleText) : titleText)}"${isMissingOnDisk ? ' disabled' : ''}>${esc(titleText)}</button>
          <div class="ext-codex-card-badges">
            ${archivedBadgeHtml}
            ${missingBadgeHtml}
            <span class="ext-readonly-badge">${esc(t.extCodexReadOnlyBadge)}</span>
            <span class="ext-codex-badge">${esc(t.extCodexExternalBadge)}</span>
          </div>
        </div>
        <div class="ext-codex-meta-row">
          <span class="ext-origin-badge${isWt ? ' is-worktree' : ''}">${esc(originLabel)}</span>
          ${branchHtml}
          ${shortSid ? `<span class="ext-codex-sid-pill" title="${esc(sid)}">${esc(shortSid)}</span>` : ''}
          ${ago ? `<span class="o2-time" data-rel-ts="${esc(relTs)}" data-rel-fmt="short">${esc(ago)}</span>` : ''}
          ${cwdHtml}
        </div>
        <div class="ext-codex-actions">
          <button type="button" class="row-act act-primary" data-action="ext-preview" data-sid="${esc(sid)}"${previewDisabledAttr}>${esc(t.extCodexPreviewBtn)}</button>
          <button type="button" class="row-act act-copy-resume" data-action="ext-copy-resume" data-sid="${esc(sid)}" title="${esc(resumeTip)}"${sid ? '' : ' disabled'}>${ICONS.copy}<span>${esc(t.codexResumeBtn)}</span></button>
          ${cwdText ? `<button type="button" class="row-act" data-action="ext-copy-cwd" data-cwd="${esc(cwdText)}">${esc(t.extCodexCopyPathBtn)}</button>` : ''}
          ${archiveActionHtml}
          <span class="spacer"></span>
          ${modelHtml}
        </div>
      </div>
    `;
  }

  function renderExternalCodexSection(snap = lastSnap) {
    const elSec =
      (typeof elExternalCodexSection !== 'undefined' && elExternalCodexSection) ||
      document.getElementById('external-codex-section');
    if (!elSec) return;
    const supported =
      typeof supportsExternalCodexSessions === 'function' && supportsExternalCodexSessions();
    const canArchive =
      typeof supportsExternalCodexArchive === 'function' && supportsExternalCodexArchive();
    const hasWorkspaceScope = Boolean(
      snap &&
        snap.scopeKey &&
        (snap.scopeKind === 'workspace' || Boolean(String(snap.workspacePath || '').trim())) &&
        (snap.hasGitRepo !== false || Boolean(snap.coordinator?.conversationId)),
    );
    if (!supported || !hasWorkspaceScope) {
      elSec.hidden = true;
      if (elSec.innerHTML) elSec.innerHTML = '';
      lastExternalCodexRenderKey = '';
      if (typeof lastExternalCodexHeaderKey !== 'undefined') lastExternalCodexHeaderKey = '';
      if (typeof lastExternalCodexListKey !== 'undefined') lastExternalCodexListKey = '';
      return;
    }

    if (!canArchive && typeof externalCodexView !== 'undefined' && externalCodexView !== 'active') {
      externalCodexView = 'active';
    }
    const curView =
      canArchive && typeof externalCodexView !== 'undefined' && externalCodexView === 'archived'
        ? 'archived'
        : 'active';

    elSec.hidden = false;
    elSec.classList?.toggle?.('is-expanded', Boolean(externalCodexExpanded));
    const t = L();
    const pageSize =
      typeof EXTERNAL_CODEX_PAGE_SIZE === 'number' && EXTERNAL_CODEX_PAGE_SIZE > 0
        ? EXTERNAL_CODEX_PAGE_SIZE
        : 40;
    const activeList = Array.isArray(externalCodexSessions) ? externalCodexSessions : [];
    const archivedList =
      typeof externalCodexArchivedSessions !== 'undefined' &&
      Array.isArray(externalCodexArchivedSessions)
        ? externalCodexArchivedSessions
        : [];
    const curList = curView === 'archived' ? archivedList : activeList;
    const curLoading =
      curView === 'archived'
        ? Boolean(typeof externalCodexArchivedLoading !== 'undefined' && externalCodexArchivedLoading)
        : Boolean(externalCodexLoading);
    const curLoaded =
      curView === 'archived'
        ? Boolean(typeof externalCodexArchivedLoaded !== 'undefined' && externalCodexArchivedLoaded)
        : Boolean(externalCodexLoaded);
    const curError =
      curView === 'archived'
        ? String(typeof externalCodexArchivedError !== 'undefined' ? externalCodexArchivedError : '')
        : String(externalCodexError || '');
    const activeCountNum = externalCodexLoaded
      ? activeList.length
      : typeof externalCodexActiveCount === 'number'
        ? externalCodexActiveCount
        : 0;
    const archivedCountNum =
      typeof externalCodexArchivedLoaded !== 'undefined' && externalCodexArchivedLoaded
        ? archivedList.length
        : typeof externalCodexArchivedCount === 'number'
          ? externalCodexArchivedCount
          : 0;
    const mutationBusy = Boolean(
      typeof externalCodexArchiveMutationInFlight !== 'undefined' &&
        externalCodexArchiveMutationInFlight,
    );

    const rawVisLimit =
      curView === 'archived'
        ? typeof externalCodexArchivedVisibleLimit === 'number'
          ? externalCodexArchivedVisibleLimit
          : pageSize
        : typeof externalCodexVisibleLimit === 'number'
          ? externalCodexVisibleLimit
          : pageSize;
    const visLimit = rawVisLimit > 0 ? rawVisLimit : pageSize;
    const visibleSessions =
      externalCodexExpanded && curList.length > visLimit ? curList.slice(0, visLimit) : curList;
    const remainingCount = Math.max(0, curList.length - visibleSessions.length);
    const nextBatchCount = Math.min(pageSize, remainingCount);

    const buildSubbarHtml = () => {
      if (!canArchive || !externalCodexExpanded) return '';
      const hasAnyMeta =
        externalCodexLoaded ||
        (typeof externalCodexArchivedLoaded !== 'undefined' && externalCodexArchivedLoaded) ||
        curView === 'archived';
      if (!hasAnyMeta) return '';
      if (curView === 'active' && (externalCodexLoading || externalCodexError)) return '';
      const activeLbl = t.extCodexViewActive || 'Active';
      const archivedLbl = t.extCodexViewArchived || 'Archived';
      const batchUnarchiveHtml =
        curView === 'archived' && curLoaded && !curLoading && !curError && curList.length > 0
          ? `<button type="button" id="btn-ext-codex-batch-unarchive" class="row-act act-ext-unarchive ext-codex-batch-unarchive-btn" data-action="ext-unarchive-all" title="${esc(t.extCodexBatchUnarchiveTip || '')}"${mutationBusy ? ' disabled' : ''}>${esc(
              typeof t.extCodexBatchUnarchiveBtn === 'function'
                ? t.extCodexBatchUnarchiveBtn(curList.length)
                : `Restore All (${curList.length})`,
            )}</button>`
          : '';
      return `
        <div class="ext-codex-subbar">
          <div class="seg-group ext-codex-view-seg" role="tablist">
            <button type="button" role="tab" id="btn-ext-codex-view-active" class="seg-btn${curView === 'active' ? ' active' : ''}" data-action="ext-view-active" aria-selected="${curView === 'active' ? 'true' : 'false'}">
              <span>${esc(activeLbl)}</span>
              <span class="ext-codex-seg-cnt tabular">${esc(String(activeCountNum))}</span>
            </button>
            <button type="button" role="tab" id="btn-ext-codex-view-archived" class="seg-btn${curView === 'archived' ? ' active' : ''}" data-action="ext-view-archived" aria-selected="${curView === 'archived' ? 'true' : 'false'}">
              <span>${esc(archivedLbl)}</span>
              <span class="ext-codex-seg-cnt tabular">${esc(String(archivedCountNum))}</span>
            </button>
          </div>
          ${batchUnarchiveHtml}
        </div>
      `;
    };

    const buildBodyInnerHtml = () => {
      if (!externalCodexExpanded) return '';
      const subbarHtml = buildSubbarHtml();
      if (curLoading) {
        const loadingMsg =
          curView === 'archived'
            ? t.extCodexArchivedLoading || t.extCodexLoading
            : t.extCodexLoading;
        return `${subbarHtml}<div class="ext-codex-state">${esc(loadingMsg)}</div>`;
      }
      if (curError) {
        return `
          ${subbarHtml}
          <div class="ext-codex-state is-err" role="alert">
            <span>${esc(curError)}</span>
            <button type="button" class="row-act" data-action="ext-retry">${esc(t.extCodexRetryBtn)}</button>
          </div>
        `;
      }
      if (!curList.length) {
        const emptyMsg =
          curView === 'archived'
            ? t.extCodexArchivedEmpty || t.extCodexEmpty
            : t.extCodexEmpty;
        return `${subbarHtml}<div class="ext-codex-state">${esc(emptyMsg)}</div>`;
      }
      const loadMoreHtml =
        remainingCount > 0
          ? `<div class="list-load-more-wrap"><button type="button" id="btn-ext-codex-load-more" class="btn-list-load-more" data-action="ext-load-more">${esc(
              typeof t.loadMoreExternalCodex === 'function'
                ? t.loadMoreExternalCodex(remainingCount, nextBatchCount)
                : `Load more (${nextBatchCount} of ${remainingCount})`,
            )}</button></div>`
          : '';
      return `${subbarHtml}<div class="ext-codex-list">${visibleSessions.map((s) => renderExternalCodexCard(s, { view: curView })).join('')}</div>${loadMoreHtml}`;
    };

    const buildSessionsSignature = (list, busyOverride = mutationBusy) =>
      list.map((s) => {
        const sidLower = String(s?.sessionId || '').trim().toLowerCase();
        const busyFlag = Boolean(
          busyOverride ||
            (typeof externalCodexBusySessionIds !== 'undefined' &&
              sidLower &&
              externalCodexBusySessionIds.has(sidLower)),
        );
        return [
          s?.sessionId || '',
          s?.updatedAt || '',
          s?.title || '',
          s?.branch || '',
          s?.cwd || '',
          s?.model || '',
          s?.matchedVia || '',
          s?.archived ? '1' : '0',
          s?.archivedAt || '',
          s?.missingOnDisk ? '1' : '0',
          busyFlag ? '1' : '0',
        ];
      });

    const buildExternalRenderKey = ({
      scopeKeyStr,
      canArchiveFlag,
      viewName,
      expandedFlag,
      loadingFlag,
      loadedFlag,
      errorStr,
      activeCnt,
      archivedCnt,
      mutBusyFlag,
      visCount,
      listRef,
    }) =>
      JSON.stringify({
        locale: curLocale,
        scopeKey: scopeKeyStr,
        canArchive: canArchiveFlag,
        view: viewName,
        expanded: expandedFlag,
        loading: loadingFlag,
        loaded: loadedFlag,
        error: errorStr,
        activeCount: activeCnt,
        archivedCount: archivedCnt,
        mutationBusy: mutBusyFlag,
        visibleCount: expandedFlag ? visCount : 0,
        sessions: expandedFlag ? buildSessionsSignature(listRef, mutBusyFlag) : listRef.length,
      });

    const computeRenderKey = (visCount) =>
      buildExternalRenderKey({
        scopeKeyStr: String(snap?.scopeKey || ''),
        canArchiveFlag: canArchive,
        viewName: curView,
        expandedFlag: externalCodexExpanded,
        loadingFlag: curLoading,
        loadedFlag: curLoaded,
        errorStr: curError,
        activeCnt: activeCountNum,
        archivedCnt: archivedCountNum,
        mutBusyFlag: mutationBusy,
        visCount,
        listRef: curList,
      });

    const appendNextExternalCodexBatch = () => {
      const liveCanArchive =
        typeof supportsExternalCodexArchive === 'function' && supportsExternalCodexArchive();
      const liveView =
        liveCanArchive && typeof externalCodexView !== 'undefined' && externalCodexView === 'archived'
          ? 'archived'
          : 'active';
      const liveActiveList = Array.isArray(externalCodexSessions) ? externalCodexSessions : [];
      const liveArchivedList =
        typeof externalCodexArchivedSessions !== 'undefined' &&
        Array.isArray(externalCodexArchivedSessions)
          ? externalCodexArchivedSessions
          : [];
      const liveList = liveView === 'archived' ? liveArchivedList : liveActiveList;
      if (!externalCodexExpanded || !liveList.length) return;
      const livePageSize =
        typeof EXTERNAL_CODEX_PAGE_SIZE === 'number' && EXTERNAL_CODEX_PAGE_SIZE > 0
          ? EXTERNAL_CODEX_PAGE_SIZE
          : 40;
      const rawPrevLimit =
        liveView === 'archived'
          ? typeof externalCodexArchivedVisibleLimit === 'number'
            ? externalCodexArchivedVisibleLimit
            : livePageSize
          : typeof externalCodexVisibleLimit === 'number'
            ? externalCodexVisibleLimit
            : livePageSize;
      const prevCount = rawPrevLimit > 0 ? rawPrevLimit : livePageSize;
      if (liveView === 'archived') {
        if (typeof externalCodexArchivedVisibleLimit === 'number') {
          externalCodexArchivedVisibleLimit = prevCount + livePageSize;
        }
      } else if (typeof externalCodexVisibleLimit === 'number') {
        externalCodexVisibleLimit = prevCount + livePageSize;
      }
      const nextLimit = prevCount + livePageSize;
      const liveT = L();
      const bodyNode = elSec.querySelector?.('.ext-codex-body');
      const listNode =
        bodyNode?.querySelector?.('.ext-codex-list') || elSec.querySelector?.('.ext-codex-list');
      if (bodyNode && listNode && typeof listNode.insertAdjacentHTML === 'function') {
        const addedSlice = liveList.slice(prevCount, nextLimit);
        if (addedSlice.length) {
          listNode.insertAdjacentHTML(
            'beforeend',
            addedSlice.map((s) => renderExternalCodexCard(s, { view: liveView })).join(''),
          );
        }
        const remAfter = Math.max(0, liveList.length - nextLimit);
        const batchAfter = Math.min(livePageSize, remAfter);
        const wrapEl = bodyNode.querySelector?.('.list-load-more-wrap');
        if (remAfter > 0) {
          const btnEl = wrapEl?.querySelector?.('#btn-ext-codex-load-more');
          const lbl =
            typeof liveT.loadMoreExternalCodex === 'function'
              ? liveT.loadMoreExternalCodex(remAfter, batchAfter)
              : `Load more (${batchAfter} of ${remAfter})`;
          if (btnEl) btnEl.textContent = lbl;
        } else if (wrapEl && typeof wrapEl.remove === 'function') {
          wrapEl.remove();
        }
        const liveMutBusy = Boolean(
          typeof externalCodexArchiveMutationInFlight !== 'undefined' &&
            externalCodexArchiveMutationInFlight,
        );
        const liveActiveCnt = externalCodexLoaded
          ? liveActiveList.length
          : typeof externalCodexActiveCount === 'number'
            ? externalCodexActiveCount
            : 0;
        const liveArchCnt =
          typeof externalCodexArchivedLoaded !== 'undefined' && externalCodexArchivedLoaded
            ? liveArchivedList.length
            : typeof externalCodexArchivedCount === 'number'
              ? externalCodexArchivedCount
              : 0;
        const nextKey = buildExternalRenderKey({
          scopeKeyStr: String(lastSnap?.scopeKey || ''),
          canArchiveFlag: liveCanArchive,
          viewName: liveView,
          expandedFlag: externalCodexExpanded,
          loadingFlag:
            liveView === 'archived'
              ? Boolean(
                  typeof externalCodexArchivedLoading !== 'undefined' &&
                    externalCodexArchivedLoading,
                )
              : Boolean(externalCodexLoading),
          loadedFlag:
            liveView === 'archived'
              ? Boolean(
                  typeof externalCodexArchivedLoaded !== 'undefined' &&
                    externalCodexArchivedLoaded,
                )
              : Boolean(externalCodexLoaded),
          errorStr:
            liveView === 'archived'
              ? String(
                  typeof externalCodexArchivedError !== 'undefined'
                    ? externalCodexArchivedError
                    : '',
                )
              : String(externalCodexError || ''),
          activeCnt: liveActiveCnt,
          archivedCnt: liveArchCnt,
          mutBusyFlag: liveMutBusy,
          visCount: Math.min(liveList.length, nextLimit),
          listRef: liveList,
        });
        lastExternalCodexRenderKey = nextKey;
        if (typeof lastExternalCodexListKey !== 'undefined') {
          lastExternalCodexListKey = nextKey;
        }
        return;
      }
      renderExternalCodexSection(lastSnap);
    };

    // Bind a single container-level delegated click listener once
    if (typeof elSec.addEventListener === 'function' && elSec.dataset?.extCodexDelegated !== '1') {
      if (elSec.dataset) elSec.dataset.extCodexDelegated = '1';
      elSec.addEventListener('click', (e) => {
        const toggleHit =
          e.target?.closest?.('#btn-ext-codex-toggle') ||
          (e.target?.id === 'btn-ext-codex-toggle' ? e.target : null);
        if (toggleHit) {
          externalCodexExpanded = !externalCodexExpanded;
          if (externalCodexExpanded) {
            const curScope = String(lastSnap?.scopeKey || '');
            const inArchView =
              typeof externalCodexView !== 'undefined' && externalCodexView === 'archived';
            const needLoad = inArchView
              ? !(typeof externalCodexArchivedLoaded !== 'undefined' && externalCodexArchivedLoaded)
              : !externalCodexLoaded;
            if (needLoad || (curScope && curScope !== externalCodexScopeKey)) {
              loadExternalCodexSessions({
                forceRefresh: false,
                includeArchived: inArchView,
              });
              return;
            }
          }
          renderExternalCodexSection(lastSnap);
          return;
        }

        const refreshHit =
          e.target?.closest?.('#btn-ext-codex-refresh') ||
          (e.target?.id === 'btn-ext-codex-refresh' ? e.target : null);
        if (refreshHit) {
          e.stopPropagation?.();
          externalCodexExpanded = true;
          const inArchView =
            typeof externalCodexView !== 'undefined' && externalCodexView === 'archived';
          loadExternalCodexSessions({
            forceRefresh: true,
            fromUserClick: true,
            includeArchived: inArchView,
          });
          return;
        }

        const actionBtn =
          e.target?.closest?.('button[data-action]') ||
          (e.target?.dataset?.action ? e.target : null);
        if (!actionBtn) return;
        const action = actionBtn.dataset?.action || '';
        if (action === 'ext-retry') {
          e.stopPropagation?.();
          const inArchView =
            typeof externalCodexView !== 'undefined' && externalCodexView === 'archived';
          loadExternalCodexSessions({
            forceRefresh: true,
            fromUserClick: true,
            includeArchived: inArchView,
          });
          return;
        }
        if (action === 'ext-view-active') {
          e.stopPropagation?.();
          if (typeof externalCodexView !== 'undefined') externalCodexView = 'active';
          lastExternalCodexRenderKey = '';
          if (!externalCodexLoaded || (lastSnap?.scopeKey && lastSnap.scopeKey !== externalCodexScopeKey)) {
            loadExternalCodexSessions({ forceRefresh: false, includeArchived: false });
          } else {
            renderExternalCodexSection(lastSnap);
          }
          return;
        }
        if (action === 'ext-view-archived') {
          e.stopPropagation?.();
          if (typeof supportsExternalCodexArchive !== 'function' || !supportsExternalCodexArchive()) {
            return;
          }
          if (typeof externalCodexView !== 'undefined') externalCodexView = 'archived';
          externalCodexExpanded = true;
          lastExternalCodexRenderKey = '';
          const archReady =
            typeof externalCodexArchivedLoaded !== 'undefined' && externalCodexArchivedLoaded;
          if (!archReady || (lastSnap?.scopeKey && lastSnap.scopeKey !== externalCodexScopeKey)) {
            loadExternalCodexSessions({ forceRefresh: false, includeArchived: true });
          } else {
            renderExternalCodexSection(lastSnap);
          }
          return;
        }
        if (action === 'ext-archive-all') {
          e.stopPropagation?.();
          if (typeof openExternalCodexArchiveModal === 'function') {
            openExternalCodexArchiveModal({
              sessions: externalCodexSessions,
              isBatch: true,
              triggerBtn: actionBtn,
            });
          }
          return;
        }
        if (action === 'ext-unarchive-all') {
          e.stopPropagation?.();
          if (typeof unarchiveExternalCodexSessionsRequest === 'function') {
            const archList =
              typeof externalCodexArchivedSessions !== 'undefined' &&
              Array.isArray(externalCodexArchivedSessions)
                ? externalCodexArchivedSessions
                : [];
            unarchiveExternalCodexSessionsRequest(
              archList.map((s) => s?.sessionId).filter(Boolean),
              { isBatch: true, triggerBtn: actionBtn },
            );
          }
          return;
        }
        if (action === 'ext-archive') {
          e.stopPropagation?.();
          const sid = String(actionBtn.dataset?.sid || '').trim();
          const validRe =
            typeof SAFE_CODEX_SESSION_ID_RE !== 'undefined'
              ? SAFE_CODEX_SESSION_ID_RE
              : /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
          if (!validRe.test(sid) || typeof openExternalCodexArchiveModal !== 'function') return;
          const sess =
            (Array.isArray(externalCodexSessions) &&
              externalCodexSessions.find((s) => s && s.sessionId === sid)) || {
              sessionId: sid,
              title: sid,
              matchedVia: 'repo',
            };
          openExternalCodexArchiveModal({
            sessions: [sess],
            isBatch: false,
            triggerBtn: actionBtn,
          });
          return;
        }
        if (action === 'ext-unarchive') {
          e.stopPropagation?.();
          const sid = String(actionBtn.dataset?.sid || '').trim();
          const validRe =
            typeof SAFE_CODEX_SESSION_ID_RE !== 'undefined'
              ? SAFE_CODEX_SESSION_ID_RE
              : /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
          if (!validRe.test(sid) || typeof unarchiveExternalCodexSessionsRequest !== 'function') {
            return;
          }
          unarchiveExternalCodexSessionsRequest([sid], {
            isBatch: false,
            triggerBtn: actionBtn,
          });
          return;
        }
        if (action === 'ext-load-more') {
          e.stopPropagation?.();
          appendNextExternalCodexBatch();
          return;
        }
        if (action === 'ext-preview') {
          e.stopPropagation?.();
          const sid = String(actionBtn.dataset?.sid || '').trim();
          if (sid && typeof openExternalCodexSessionDrawer === 'function') {
            openExternalCodexSessionDrawer(sid);
          }
          return;
        }
        if (action === 'ext-copy-resume') {
          e.stopPropagation?.();
          const sid = String(actionBtn.dataset?.sid || '').trim();
          const lt = L();
          const validRe =
            typeof SAFE_CODEX_SESSION_ID_RE !== 'undefined'
              ? SAFE_CODEX_SESSION_ID_RE
              : /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
          if (!validRe.test(sid)) {
            if (typeof flashToast === 'function') {
              flashToast(lt.codexResumeMissingToast, 'warn', 3000);
            }
            return;
          }
          copyText(`codex resume ${sid}`, lt.codexResumeCopiedToast);
          return;
        }
        if (action === 'ext-copy-cwd') {
          e.stopPropagation?.();
          const cwd = String(actionBtn.dataset?.cwd || '').trim();
          // eslint-disable-next-line no-control-regex
          if (!cwd || /[\r\n\x00-\x1f\x7f]/.test(cwd)) return;
          copyText(cwd, L().copiedPath);
        }
      });
    }

    const renderKey = computeRenderKey(visibleSessions.length);
    if (renderKey === lastExternalCodexRenderKey) return;
    lastExternalCodexRenderKey = renderKey;

    const showBatchArchiveBtn = Boolean(
      canArchive && externalCodexLoaded && activeList.length > 0 && curView === 'active',
    );
    const batchArchiveLbl =
      typeof t.extCodexBatchArchiveBtn === 'function'
        ? t.extCodexBatchArchiveBtn(activeList.length)
        : `Archive All (${activeList.length})`;
    const badgeText = canArchive
      ? t.extCodexLocalArchiveBadge || 'Local archive'
      : t.extCodexReadOnlyBadge;
    const badgeTip = canArchive ? t.extCodexLocalArchiveBadgeTip || '' : '';

    const hdrEl = elSec.querySelector?.('.ext-codex-hdr');
    const bodyEl = elSec.querySelector?.('.ext-codex-body');
    const existingBatchBtn = hdrEl?.querySelector?.('#btn-ext-codex-batch-archive') || null;
    const canReuseHeader = Boolean(hdrEl && bodyEl && (!canArchive || existingBatchBtn));

    if (canReuseHeader) {
      const nextHeaderStateKey = JSON.stringify({
        locale: String(curLocale || 'en'),
        canArchive,
        badgeText,
        badgeTip,
      });
      const toggleBtn = hdrEl.querySelector?.('#btn-ext-codex-toggle');
      const refreshBtn = hdrEl.querySelector?.('#btn-ext-codex-refresh');
      if (toggleBtn) {
        toggleBtn.setAttribute?.('aria-expanded', externalCodexExpanded ? 'true' : 'false');
        if (typeof lastExternalCodexHeaderKey !== 'undefined' && lastExternalCodexHeaderKey !== nextHeaderStateKey) {
          toggleBtn.title = t.extCodexToggleTip;
          const titleSpan = toggleBtn.querySelector?.('.ext-codex-title-text');
          if (titleSpan) titleSpan.textContent = t.extCodexSecTitle;
          const roSpan = toggleBtn.querySelector?.('.ext-readonly-badge');
          if (roSpan) {
            roSpan.textContent = badgeText;
            roSpan.title = badgeTip;
            roSpan.classList?.toggle?.('is-local-archive', canArchive);
          }
        }
      }
      const countEl = hdrEl.querySelector?.('.ext-codex-count');
      if (countEl) {
        countEl.hidden = !externalCodexLoaded;
        if (externalCodexLoaded) countEl.textContent = String(activeList.length);
      }
      if (existingBatchBtn) {
        existingBatchBtn.hidden = !showBatchArchiveBtn;
        existingBatchBtn.disabled = mutationBusy;
        existingBatchBtn.title = t.extCodexBatchArchiveTip || '';
        const batchLblSpan = existingBatchBtn.querySelector?.('span');
        if (batchLblSpan) batchLblSpan.textContent = batchArchiveLbl;
        else existingBatchBtn.textContent = batchArchiveLbl;
      }
      if (refreshBtn) {
        refreshBtn.disabled = Boolean(externalCodexLoading || curLoading);
        if (typeof lastExternalCodexHeaderKey !== 'undefined' && lastExternalCodexHeaderKey !== nextHeaderStateKey) {
          refreshBtn.title = t.extCodexRefreshTip;
          const lblSpan = refreshBtn.querySelector?.('span');
          if (lblSpan) lblSpan.textContent = t.extCodexRefreshBtn;
        }
      }
      if (typeof lastExternalCodexHeaderKey !== 'undefined') {
        lastExternalCodexHeaderKey = nextHeaderStateKey;
      }

      const listKey = renderKey;
      const hasListKey = typeof lastExternalCodexListKey !== 'undefined';
      if (!externalCodexExpanded) {
        if (bodyEl.innerHTML) bodyEl.innerHTML = '';
        if (hasListKey) lastExternalCodexListKey = '';
      } else if (!hasListKey || listKey !== lastExternalCodexListKey || !bodyEl.innerHTML) {
        if (hasListKey) lastExternalCodexListKey = listKey;
        bodyEl.innerHTML = buildBodyInnerHtml();
      }
      return;
    }

    const bodyHtml = buildBodyInnerHtml();
    const countSpan = `<span class="ext-codex-count tabular"${externalCodexLoaded ? '' : ' hidden'}>${externalCodexLoaded ? activeList.length : ''}</span>`;
    if (typeof lastExternalCodexHeaderKey !== 'undefined') {
      lastExternalCodexHeaderKey = JSON.stringify({
        locale: String(curLocale || 'en'),
        canArchive,
        badgeText,
        badgeTip,
      });
    }
    if (typeof lastExternalCodexListKey !== 'undefined') {
      lastExternalCodexListKey = externalCodexExpanded ? renderKey : '';
    }
    const batchArchiveBtnHtml = canArchive
      ? `<button type="button" id="btn-ext-codex-batch-archive" class="row-act act-ext-archive ext-codex-batch-archive-btn" data-action="ext-archive-all" title="${esc(t.extCodexBatchArchiveTip || '')}"${showBatchArchiveBtn ? '' : ' hidden'}${mutationBusy ? ' disabled' : ''}><span>${esc(batchArchiveLbl)}</span></button>`
      : '';

    elSec.innerHTML = `
      <div class="ext-codex-hdr">
        <button type="button" id="btn-ext-codex-toggle" class="ext-codex-toggle" aria-expanded="${externalCodexExpanded ? 'true' : 'false'}" title="${esc(t.extCodexToggleTip)}">
          <span class="ext-codex-toggle-chev" aria-hidden="true">${ICONS.chevronRight}</span>
          <span class="ext-codex-title-text">${esc(t.extCodexSecTitle)}</span>
          ${countSpan}
          <span class="ext-readonly-badge${canArchive ? ' is-local-archive' : ''}"${badgeTip ? ` title="${esc(badgeTip)}"` : ''}>${esc(badgeText)}</span>
        </button>
        <div class="ext-codex-hdr-actions">
          ${batchArchiveBtnHtml}
          <button type="button" id="btn-ext-codex-refresh" class="row-act ext-codex-refresh-btn" title="${esc(t.extCodexRefreshTip)}"${externalCodexLoading || curLoading ? ' disabled' : ''}>
            ${ICONS.refresh}
            <span>${esc(t.extCodexRefreshBtn)}</span>
          </button>
        </div>
      </div>
      <div class="ext-codex-body">${bodyHtml}</div>
    `;
  }

  async function loadExternalCodexSessions({
    forceRefresh = false,
    fromUserClick = false,
    includeArchived = false,
  } = {}) {
    if (typeof supportsExternalCodexSessions !== 'function' || !supportsExternalCodexSessions()) {
      return null;
    }
    const reqEpoch = scopeEpoch;
    const reqScopeKey = String(lastSnap?.scopeKey || '');
    const nowMs = Date.now();
    const debounceMs =
      typeof EXTERNAL_CODEX_REFRESH_DEBOUNCE_MS === 'number'
        ? EXTERNAL_CODEX_REFRESH_DEBOUNCE_MS
        : 800;
    const canArchive =
      typeof supportsExternalCodexArchive === 'function' && supportsExternalCodexArchive();
    const wantArchived = Boolean(
      canArchive &&
        (includeArchived ||
          (typeof externalCodexView !== 'undefined' && externalCodexView === 'archived')),
    );

    if (!forceRefresh && !externalCodexExpanded) {
      return null;
    }

    if (
      typeof externalCodexInFlightPromise !== 'undefined' &&
      externalCodexInFlightPromise &&
      typeof externalCodexInFlightScopeKey !== 'undefined' &&
      externalCodexInFlightScopeKey === reqScopeKey &&
      typeof externalCodexInFlightEpoch !== 'undefined' &&
      externalCodexInFlightEpoch === reqEpoch &&
      (!forceRefresh || (typeof externalCodexInFlightForce !== 'undefined' && externalCodexInFlightForce)) &&
      (!wantArchived ||
        (typeof externalCodexInFlightIncludeArchived !== 'undefined' &&
          externalCodexInFlightIncludeArchived))
    ) {
      return externalCodexInFlightPromise;
    }

    const targetLoaded = wantArchived
      ? Boolean(typeof externalCodexArchivedLoaded !== 'undefined' && externalCodexArchivedLoaded)
      : externalCodexLoaded;
    const targetError = wantArchived
      ? String(typeof externalCodexArchivedError !== 'undefined' ? externalCodexArchivedError : '')
      : externalCodexError;

    if (
      forceRefresh &&
      fromUserClick &&
      !targetError &&
      targetLoaded &&
      externalCodexScopeKey === reqScopeKey &&
      typeof externalCodexRefreshLastAt === 'number' &&
      externalCodexRefreshLastAt > 0 &&
      nowMs - externalCodexRefreshLastAt < debounceMs
    ) {
      return wantArchived && typeof externalCodexArchivedSessions !== 'undefined'
        ? externalCodexArchivedSessions
        : externalCodexSessions;
    }

    if (externalCodexAbortController) {
      try {
        externalCodexAbortController.abort();
      } catch {
        // Ignore abort errors
      }
      externalCodexAbortController = null;
    }
    const reqSeq = ++externalCodexReqSeq;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    externalCodexAbortController = controller;
    if (wantArchived && externalCodexLoaded && !forceRefresh) {
      if (typeof externalCodexArchivedLoading !== 'undefined') externalCodexArchivedLoading = true;
      if (typeof externalCodexArchivedError !== 'undefined') externalCodexArchivedError = '';
    } else {
      externalCodexLoading = true;
      externalCodexError = '';
      if (wantArchived && typeof externalCodexArchivedLoading !== 'undefined') {
        externalCodexArchivedLoading = true;
      }
      if (wantArchived && typeof externalCodexArchivedError !== 'undefined') {
        externalCodexArchivedError = '';
      }
    }
    if (typeof externalCodexInFlightForce !== 'undefined') externalCodexInFlightForce = Boolean(forceRefresh);
    if (typeof externalCodexInFlightIncludeArchived !== 'undefined') {
      externalCodexInFlightIncludeArchived = wantArchived;
    }
    if (typeof externalCodexInFlightScopeKey !== 'undefined') externalCodexInFlightScopeKey = reqScopeKey;
    if (typeof externalCodexInFlightEpoch !== 'undefined') externalCodexInFlightEpoch = reqEpoch;
    renderExternalCodexSection(lastSnap);

    const runPromise = (async () => {
      try {
        const qs = new URLSearchParams(
          buildScopePayload(
            {
              refresh: forceRefresh ? '1' : '0',
            },
            { stripUnmatchedHostConv: true },
          ),
        );
        if (wantArchived) qs.set('includeArchived', '1');
        const { data } = await fetchJsonWithTimeout(
          `/api/external_codex_sessions?${qs}`,
          { method: 'GET' },
          {
            timeoutMs: API_READ_TIMEOUT_MS,
            signal: controller ? controller.signal : null,
          },
        );
        if (reqSeq !== externalCodexReqSeq || reqEpoch !== scopeEpoch) return null;
        if (data?.locale && typeof applyLocale === 'function') {
          applyLocale(data.locale);
        }
        if (typeof inspectServerInfo === 'function') {
          inspectServerInfo(data);
        }
        if (!data || data.ok === false) {
          const errStr = String(data?.error || L().extCodexLoadErr);
          if (wantArchived && typeof externalCodexArchivedError !== 'undefined') {
            externalCodexArchivedError = errStr;
          }
          if (!wantArchived || !externalCodexLoaded) {
            externalCodexError = errStr;
          }
        } else if (data.scoped === false) {
          externalCodexSessions = [];
          externalCodexLoaded = false;
          externalCodexScopeKey = '';
          externalCodexError = '';
          if (typeof externalCodexArchivedSessions !== 'undefined') externalCodexArchivedSessions = [];
          if (typeof externalCodexArchivedLoaded !== 'undefined') externalCodexArchivedLoaded = false;
          if (typeof externalCodexArchivedError !== 'undefined') externalCodexArchivedError = '';
          if (typeof externalCodexActiveCount !== 'undefined') externalCodexActiveCount = 0;
          if (typeof externalCodexArchivedCount !== 'undefined') externalCodexArchivedCount = 0;
          if (typeof externalCodexVisibleLimit !== 'undefined') {
            externalCodexVisibleLimit =
              typeof EXTERNAL_CODEX_PAGE_SIZE === 'number' ? EXTERNAL_CODEX_PAGE_SIZE : 40;
          }
          if (typeof externalCodexArchivedVisibleLimit !== 'undefined') {
            externalCodexArchivedVisibleLimit =
              typeof EXTERNAL_CODEX_PAGE_SIZE === 'number' ? EXTERNAL_CODEX_PAGE_SIZE : 40;
          }
          if (data.hasGitRepo === false && lastSnap && typeof lastSnap === 'object') {
            lastSnap = { ...lastSnap, hasGitRepo: false };
            externalCodexExpanded = false;
          }
        } else {
          const nextList = Array.isArray(data.sessions) ? data.sessions : [];
          const nextScopeKey = String(data.scopeKey || reqScopeKey);
          const scopeChangedHere = externalCodexScopeKey !== nextScopeKey;
          if (scopeChangedHere && typeof externalCodexVisibleLimit !== 'undefined') {
            externalCodexVisibleLimit =
              typeof EXTERNAL_CODEX_PAGE_SIZE === 'number' ? EXTERNAL_CODEX_PAGE_SIZE : 40;
          }
          if (scopeChangedHere && typeof externalCodexArchivedVisibleLimit !== 'undefined') {
            externalCodexArchivedVisibleLimit =
              typeof EXTERNAL_CODEX_PAGE_SIZE === 'number' ? EXTERNAL_CODEX_PAGE_SIZE : 40;
          }
          externalCodexSessions = nextList;
          externalCodexLoaded = true;
          externalCodexScopeKey = nextScopeKey;
          externalCodexError = '';
          if (typeof externalCodexActiveCount === 'number') {
            externalCodexActiveCount = Number.isFinite(Number(data.activeCount))
              ? Number(data.activeCount)
              : nextList.length;
          }
          const respArchivedCount = Number.isFinite(Number(data.archivedCount))
            ? Number(data.archivedCount)
            : Array.isArray(data.archivedSessions)
              ? data.archivedSessions.length
              : 0;
          if (Array.isArray(data.archivedSessions)) {
            if (typeof externalCodexArchivedSessions !== 'undefined') {
              externalCodexArchivedSessions = data.archivedSessions;
            }
            if (typeof externalCodexArchivedLoaded !== 'undefined') externalCodexArchivedLoaded = true;
            if (typeof externalCodexArchivedError !== 'undefined') externalCodexArchivedError = '';
          } else if (
            typeof externalCodexArchivedLoaded !== 'undefined' &&
            externalCodexArchivedLoaded &&
            (scopeChangedHere ||
              (typeof externalCodexArchivedSessions !== 'undefined' &&
                respArchivedCount !== externalCodexArchivedSessions.length))
          ) {
            externalCodexArchivedLoaded = false;
          }
          if (typeof externalCodexArchivedCount === 'number') {
            externalCodexArchivedCount = respArchivedCount;
          }
          if (forceRefresh && typeof externalCodexRefreshLastAt !== 'undefined') {
            externalCodexRefreshLastAt = Date.now();
          }
        }
        return wantArchived && typeof externalCodexArchivedSessions !== 'undefined'
          ? externalCodexArchivedSessions
          : externalCodexSessions;
      } catch (err) {
        if (err?.code === 'aborted' || reqSeq !== externalCodexReqSeq || reqEpoch !== scopeEpoch) {
          return null;
        }
        const errStr = String(err?.message || L().extCodexLoadErr);
        if (wantArchived && typeof externalCodexArchivedError !== 'undefined') {
          externalCodexArchivedError = errStr;
        }
        if (!wantArchived || !externalCodexLoaded) {
          externalCodexError = errStr;
        }
        return null;
      } finally {
        if (reqSeq === externalCodexReqSeq) {
          externalCodexLoading = false;
          if (typeof externalCodexArchivedLoading !== 'undefined') {
            externalCodexArchivedLoading = false;
          }
          if (externalCodexAbortController === controller) {
            externalCodexAbortController = null;
          }
          if (typeof externalCodexInFlightPromise !== 'undefined') {
            externalCodexInFlightPromise = null;
            externalCodexInFlightForce = false;
            if (typeof externalCodexInFlightIncludeArchived !== 'undefined') {
              externalCodexInFlightIncludeArchived = false;
            }
            externalCodexInFlightScopeKey = '';
            externalCodexInFlightEpoch = -1;
          }
          if (reqEpoch === scopeEpoch) {
            renderExternalCodexSection(lastSnap);
          }
        }
      }
    })();

    if (typeof externalCodexInFlightPromise !== 'undefined') {
      externalCodexInFlightPromise = runPromise;
    }
    return runPromise;
  }

  function abortOpenExternalCodexRequest() {
    openExternalCodexReqSeq += 1;
    if (openExternalCodexAbortController) {
      try {
        openExternalCodexAbortController.abort();
      } catch {
        // Ignore abort errors
      }
      openExternalCodexAbortController = null;
    }
  }

  function applyExternalReadOnlyUiState(isExt) {
    const ext = Boolean(isExt);
    const t = L();
    if (typeof elComposerWrap !== 'undefined' && elComposerWrap) {
      elComposerWrap.hidden = ext;
    }
    if (typeof elChatInput !== 'undefined' && elChatInput) {
      elChatInput.disabled = ext;
    }
    if (typeof elSendBtn !== 'undefined' && elSendBtn && ext) {
      elSendBtn.disabled = true;
    }
    if (typeof elExtReadonlyFooter !== 'undefined' && elExtReadonlyFooter) {
      if (ext) {
        const notice = t.extCodexFooterNotice || 'Read-only preview';
        elExtReadonlyFooter.innerHTML = `<span class="ext-readonly-footer-msg" title="${esc(notice)}">${esc(notice)}</span>`;
        elExtReadonlyFooter.hidden = false;
      } else {
        elExtReadonlyFooter.hidden = true;
        elExtReadonlyFooter.innerHTML = '';
      }
    }
    if (typeof elExtSessionMetaBar !== 'undefined' && elExtSessionMetaBar && !ext) {
      elExtSessionMetaBar.hidden = true;
      elExtSessionMetaBar.innerHTML = '';
    }
    const toggleHidden = (id, hidden) => {
      const node = typeof document !== 'undefined' ? document.getElementById(id) : null;
      if (node) node.hidden = hidden;
    };
    if (ext) {
      toggleHidden('btn-sync-coord', true);
      toggleHidden('btn-chat-coord', true);
      toggleHidden('btn-archive-cur', true);
      toggleHidden('btn-clean-wt-cur', true);
      toggleHidden('btn-popout-cur', true);
      toggleHidden('chat-status-dot', true);
      toggleHidden('chat-sandbox-badge', true);
      if (typeof elLiveBar !== 'undefined' && elLiveBar) elLiveBar.hidden = true;
      if (typeof elBtnExtDetailRefresh !== 'undefined' && elBtnExtDetailRefresh) {
        elBtnExtDetailRefresh.hidden = false;
        const tip = t.extCodexRefreshDetailTip || t.extCodexRefreshTip || 'Refresh';
        elBtnExtDetailRefresh.title = tip;
        elBtnExtDetailRefresh.setAttribute?.('aria-label', tip);
      }
    } else {
      toggleHidden('btn-sync-coord', false);
      toggleHidden('chat-status-dot', false);
      toggleHidden('chat-engine-badge', true);
      const hdrCopyResumeBtn =
        typeof document !== 'undefined' ? document.getElementById('btn-copy-codex-resume') : null;
      if (hdrCopyResumeBtn) {
        hdrCopyResumeBtn.hidden = true;
        hdrCopyResumeBtn.disabled = true;
        if (hdrCopyResumeBtn.dataset) hdrCopyResumeBtn.dataset.sessionId = '';
      }
      const extArchBtn =
        (typeof elBtnExtArchiveCur !== 'undefined' && elBtnExtArchiveCur) ||
        (typeof document !== 'undefined' ? document.getElementById('btn-ext-archive-cur') : null);
      if (extArchBtn) {
        extArchBtn.hidden = true;
        extArchBtn.disabled = true;
        extArchBtn.className = 'row-act';
        if (extArchBtn.dataset) {
          extArchBtn.dataset.sessionId = '';
          extArchBtn.dataset.extAction = '';
        }
      }
      if (typeof elBtnExtDetailRefresh !== 'undefined' && elBtnExtDetailRefresh) {
        elBtnExtDetailRefresh.hidden = true;
        elBtnExtDetailRefresh.disabled = false;
      }
    }
  }

  function renderExternalCodexHeader(sess) {
    const t = L();
    if (!sess || typeof sess !== 'object') return;
    openExternalCodexSessionObj = sess;
    openThreadObj = null;
    applyExternalReadOnlyUiState(true);

    const canArchive =
      typeof supportsExternalCodexArchive === 'function' && supportsExternalCodexArchive();
    const isArchived = Boolean(sess.archived);
    const sidRe =
      typeof SAFE_CODEX_SESSION_ID_RE !== 'undefined'
        ? SAFE_CODEX_SESSION_ID_RE
        : /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
    const rawSid = String(sess.sessionId || openExternalCodexSessionId || '').trim();
    const safeSid = sidRe.test(rawSid) ? rawSid : '';
    const sidLower = safeSid.toLowerCase();
    const isBusy = Boolean(
      (typeof externalCodexArchiveMutationInFlight !== 'undefined' &&
        externalCodexArchiveMutationInFlight) ||
        (typeof externalCodexBusySessionIds !== 'undefined' &&
          sidLower &&
          externalCodexBusySessionIds.has(sidLower)),
    );

    const chatTidEl = document.getElementById('chat-tid');
    if (chatTidEl) {
      chatTidEl.textContent = t.extCodexReadOnlyBadge || 'Read-only';
      chatTidEl.title = safeSid
        ? `${t.extCodexExternalBadge || 'External Codex'} - ${safeSid}`
        : t.extCodexExternalBadge || 'External Codex';
      if (chatTidEl.dataset) chatTidEl.dataset.threadId = '';
    }

    const titleEl = document.getElementById('chat-title-text');
    const titleStr = String(sess.title || safeSid || t.extCodexExternalBadge || '').trim();
    if (titleEl) {
      titleEl.textContent = titleStr;
      titleEl.title = titleStr;
    }

    const rawHeaderCwd = String(sess.cwd || '').trim();
    // eslint-disable-next-line no-control-regex
    const cwdStr = /[\r\n\x00-\x1f\x7f]/.test(rawHeaderCwd) ? '' : rawHeaderCwd;

    const hdrEngineBadge = document.getElementById('chat-engine-badge');
    if (hdrEngineBadge) {
      hdrEngineBadge.hidden = false;
      hdrEngineBadge.textContent = t.extCodexExternalBadge || 'External Codex';
      hdrEngineBadge.title = cwdStr || t.extCodexExternalBadge || '';
    }

    const hdrCopyResumeBtn = document.getElementById('btn-copy-codex-resume');
    if (hdrCopyResumeBtn) {
      hdrCopyResumeBtn.hidden = false;
      hdrCopyResumeBtn.disabled = !safeSid;
      if (hdrCopyResumeBtn.dataset) hdrCopyResumeBtn.dataset.sessionId = safeSid;
      hdrCopyResumeBtn.title =
        typeof t.codexResumeBtnTip === 'function'
          ? t.codexResumeBtnTip(safeSid)
          : safeSid
            ? `codex resume ${safeSid}`
            : '';
      hdrCopyResumeBtn.innerHTML = `${ICONS.copy}<span>${esc(t.codexResumeBtn || 'Copy resume')}</span>`;
    }

    const extArchBtn =
      (typeof elBtnExtArchiveCur !== 'undefined' && elBtnExtArchiveCur) ||
      (typeof document !== 'undefined' ? document.getElementById('btn-ext-archive-cur') : null);
    if (extArchBtn) {
      if (!canArchive || !safeSid) {
        extArchBtn.hidden = true;
        extArchBtn.disabled = true;
        extArchBtn.className = 'row-act';
        if (extArchBtn.dataset) {
          extArchBtn.dataset.sessionId = '';
          extArchBtn.dataset.extAction = '';
        }
      } else {
        extArchBtn.hidden = false;
        extArchBtn.disabled = isBusy;
        extArchBtn.className = isArchived ? 'row-act act-ext-unarchive' : 'row-act act-ext-archive';
        extArchBtn.textContent = isArchived
          ? t.extCodexUnarchiveBtn || 'Restore'
          : t.extCodexArchiveBtn || 'Archive';
        extArchBtn.title = isArchived
          ? t.extCodexUnarchiveBtnTip || ''
          : t.extCodexArchiveBtnTip || '';
        if (extArchBtn.dataset) {
          extArchBtn.dataset.sessionId = safeSid;
          extArchBtn.dataset.extAction = isArchived ? 'unarchive' : 'archive';
        }
      }
    }

    if (typeof elExtSessionMetaBar !== 'undefined' && elExtSessionMetaBar) {
      const originIsWt = sess.matchedVia === 'worktree';
      const originLabel = originIsWt
        ? t.extCodexOriginWorktree || 'Worktree'
        : t.extCodexOriginRepo || 'Main Repo';
      const archivedBadgeHtml = isArchived
        ? `<span class="ext-archived-badge">${esc(t.extCodexArchivedBadge || 'Archived')}</span>`
        : '';
      const branchPill = sess.branch
        ? `<span class="ext-codex-branch-pill" title="${esc(sess.branch)}">${esc(sess.branch)}</span>`
        : '';
      const cwdHtml = cwdStr
        ? `<span class="ext-session-meta-cwd" title="${esc(cwdStr)}">${esc(cwdStr)}</span>`
        : '';
      let truncHtml = '';
      if (sess.truncated) {
        const totalMb = Math.max(0.1, Number(((Number(sess.fileSize) || 0) / (1024 * 1024)).toFixed(1)));
        const shownMb = Math.min(totalMb, 4);
        const truncText =
          typeof t.extCodexTruncatedHint === 'function'
            ? t.extCodexTruncatedHint(shownMb, totalMb)
            : `${shownMb}MB / ${totalMb}MB`;
        truncHtml = `<span class="ext-session-meta-trunc">${esc(truncText)}</span>`;
      }
      const pathBtnHtml = cwdStr
        ? `<button type="button" class="row-act" data-action="copy-ext-meta-path" title="${esc(cwdStr)}">${ICONS.copy}<span>${esc(t.extCodexCopyPathBtn || 'Path')}</span></button>`
        : '';
      const metaNoticeText =
        canArchive && t.extCodexMetaLocalArchiveNotice
          ? t.extCodexMetaLocalArchiveNotice
          : t.extCodexMetaReadOnlyNotice || '';
      elExtSessionMetaBar.innerHTML = `<span class="ext-readonly-badge">${esc(t.extCodexReadOnlyBadge || 'Read-only')}</span>${archivedBadgeHtml}<span class="ext-origin-badge${originIsWt ? ' is-worktree' : ''}">${esc(originLabel)}</span>${branchPill}${cwdHtml}${truncHtml}${pathBtnHtml}<span class="ext-session-meta-notice">${esc(metaNoticeText)}</span>`;
      elExtSessionMetaBar.hidden = false;
      if (typeof elExtSessionMetaBar.querySelector === 'function') {
        const pathBtn = elExtSessionMetaBar.querySelector('[data-action="copy-ext-meta-path"]');
        if (pathBtn && typeof pathBtn.addEventListener === 'function') {
          pathBtn.addEventListener('click', () => {
            // eslint-disable-next-line no-control-regex
            if (cwdStr && !/[\r\n\x00-\x1f\x7f]/.test(cwdStr)) {
              copyText(cwdStr, t.copiedPath);
            }
          });
        }
      }
    }
  }

  async function openExternalCodexSessionDrawer(sessionId) {
    const sidRe =
      typeof SAFE_CODEX_SESSION_ID_RE !== 'undefined'
        ? SAFE_CODEX_SESSION_ID_RE
        : /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
    const sid = String(sessionId || '').trim();
    if (!sidRe.test(sid)) return;
    if (typeof supportsExternalCodexSessions === 'function' && !supportsExternalCodexSessions()) {
      return;
    }

    abortOpenThreadRequest();
    abortOpenExternalCodexRequest();
    closeModelMenu({ restoreHeader: false });
    if (typeof resetSlashComposerState === 'function') {
      resetSlashComposerState({ resetCatalog: false });
    }
    clearToast({ target: 'board', onlyTone: 'err' });
    clearToast({ target: 'thread' });
    settingsScreenOpen = false;
    if (elSettingsScreen) elSettingsScreen.hidden = true;
    if ((!elBoardScreen || !elBoardScreen.hidden) && elBoardBody) {
      boardScrollTop = elBoardBody.scrollTop;
    }

    openThreadId = '';
    openThreadObj = null;
    openThreadEpochRetryCount = 0;
    openExternalCodexSessionId = sid;
    if (typeof openExternalCodexStamp !== 'undefined') openExternalCodexStamp = '';
    lastThreadStamp = '';
    lastRenderedItems = null;
    openTraceIds.clear();
    closedLiveTraceIds.clear();
    openSubDetailIds.clear();
    if (typeof expandedUserMsgIds !== 'undefined') expandedUserMsgIds.clear();
    if (typeof threadVisibleCount !== 'undefined') {
      threadVisibleCount =
        typeof THREAD_HISTORY_PAGE_SIZE === 'number' ? THREAD_HISTORY_PAGE_SIZE : 40;
    }
    briefExpanded = false;

    const findExtPreview = (list) =>
      Array.isArray(list) ? list.find((s) => s && s.sessionId === sid) || null : null;
    const preview =
      findExtPreview(externalCodexSessions) ||
      (typeof externalCodexArchivedSessions !== 'undefined'
        ? findExtPreview(externalCodexArchivedSessions)
        : null);
    renderExternalCodexHeader(
      preview || {
        sessionId: sid,
        title: sid,
        matchedVia: 'repo',
        cwd: '',
        branch: '',
      },
    );

    if (lastSnap && Array.isArray(lastSnap.threads)) {
      const otherRunning = lastSnap.threads.filter((x) => !x.archived && x.bucket === 'working').length;
      const otherBadge = document.getElementById('other-running-badge');
      if (otherBadge) otherBadge.textContent = otherRunning > 0 ? `${otherRunning}` : '';
    }

    elBoardScreen.hidden = true;
    const wasThreadHidden = Boolean(elThreadScreen.hidden);
    elThreadScreen.hidden = false;
    if (!wasThreadHidden) {
      elThreadScreen.classList.remove('screen-slide');
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => elThreadScreen.classList.add('screen-slide'));
      } else {
        elThreadScreen.classList.add('screen-slide');
      }
    } else {
      elThreadScreen.classList.add('screen-slide');
    }
    if (typeof syncLiveDurationTimer === 'function') syncLiveDurationTimer();

    elChatStream.innerHTML = renderSkeletonLoader();
    await refreshOpenExternalCodexSession({ forceBottom: true });
  }

  async function refreshOpenExternalCodexSession({ forceBottom = false } = {}) {
    const sid = String(openExternalCodexSessionId || '').trim();
    if (!sid) return;
    if (typeof supportsExternalCodexSessions === 'function' && !supportsExternalCodexSessions()) {
      return;
    }
    if (openExternalCodexAbortController) {
      try {
        openExternalCodexAbortController.abort();
      } catch {
        // Ignore abort errors
      }
    }
    const reqSeq = ++openExternalCodexReqSeq;
    const reqEpoch = scopeEpoch;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    openExternalCodexAbortController = controller;
    if (elBtnExtDetailRefresh) elBtnExtDetailRefresh.disabled = true;

    try {
      const curStamp =
        !forceBottom &&
        Array.isArray(lastRenderedItems) &&
        typeof openExternalCodexStamp === 'string'
          ? openExternalCodexStamp
          : '';
      const qs = new URLSearchParams(
        buildScopePayload(
          {
            sessionId: sid,
          },
          { stripUnmatchedHostConv: true },
        ),
      );
      if (curStamp) qs.set('stamp', curStamp);
      const url = `/api/external_codex_session_detail?${qs}`;
      const { data } = await fetchJsonWithTimeout(
        url,
        { method: 'GET' },
        {
          timeoutMs: API_READ_TIMEOUT_MS,
          signal: controller ? controller.signal : null,
        },
      );
      if (reqSeq !== openExternalCodexReqSeq || reqEpoch !== scopeEpoch || openExternalCodexSessionId !== sid) {
        return;
      }
      if (!data || typeof data !== 'object') {
        if (lastRenderedItems === null) {
          renderThreadLoadError(L().apiInvalidJsonErr);
        }
        return;
      }
      if (data.locale) applyLocale(data.locale);
      if (typeof inspectServerInfo === 'function') {
        inspectServerInfo(data);
      }
      if (!data.ok) {
        renderThreadLoadError(data.error || L().extCodexLoadErr || L().threadLoadErrFallback);
        return;
      }
      if (typeof clearExpiredToastOnRecovery === 'function') {
        clearExpiredToastOnRecovery({ prevLiveOk: true });
      }
      if (data.unchanged === true && Array.isArray(lastRenderedItems)) {
        const nextStamp = String(data.stamp || curStamp || '');
        if (typeof openExternalCodexStamp !== 'undefined') openExternalCodexStamp = nextStamp;
        lastThreadStamp = nextStamp;
        if (typeof openExternalCodexSessionObj !== 'undefined' && openExternalCodexSessionObj) {
          const nextArchived =
            typeof data.archived === 'boolean'
              ? data.archived
              : Boolean(openExternalCodexSessionObj.archived);
          const nextArchivedAt =
            typeof data.archivedAt === 'string'
              ? data.archivedAt
              : String(openExternalCodexSessionObj.archivedAt || '');
          if (
            Boolean(openExternalCodexSessionObj.archived) !== nextArchived ||
            String(openExternalCodexSessionObj.archivedAt || '') !== nextArchivedAt
          ) {
            renderExternalCodexHeader({
              ...openExternalCodexSessionObj,
              archived: nextArchived,
              archivedAt: nextArchivedAt,
            });
          }
        }
        if (typeof refreshRelativeTimeElements === 'function' && elChatStream) {
          refreshRelativeTimeElements(elChatStream);
        }
        return;
      }
      if (data.session) {
        renderExternalCodexHeader({
          ...data.session,
          ...(typeof data.archived === 'boolean' ? { archived: data.archived } : {}),
          ...(typeof data.archivedAt === 'string' ? { archivedAt: data.archivedAt } : {}),
        });
      }
      if (Array.isArray(data.items)) {
        const nextStamp = String(data.stamp || '');
        if (typeof openExternalCodexStamp !== 'undefined') openExternalCodexStamp = nextStamp;
        lastThreadStamp = nextStamp;
        renderThreadItems(data.items, forceBottom);
        if (elChatStream) elChatStream._lastRelRefreshAt = Date.now();
      } else if (lastRenderedItems === null) {
        if (typeof openExternalCodexStamp !== 'undefined') openExternalCodexStamp = '';
        lastThreadStamp = '';
        renderThreadLoadError(L().extCodexLoadErr || L().threadLoadErrFallback);
      }
    } catch (err) {
      if (
        err?.code === 'aborted' ||
        reqSeq !== openExternalCodexReqSeq ||
        reqEpoch !== scopeEpoch ||
        openExternalCodexSessionId !== sid
      ) {
        return;
      }
      if (lastRenderedItems === null) {
        renderThreadLoadError(err?.message || L().extCodexLoadErr || L().threadLoadErrFallback);
      } else {
        flashToast(err?.message || L().extCodexLoadErr || L().threadLoadErrFallback, 'err', 4200);
      }
    } finally {
      if (reqSeq === openExternalCodexReqSeq) {
        if (openExternalCodexAbortController === controller) {
          openExternalCodexAbortController = null;
        }
        if (elBtnExtDetailRefresh) elBtnExtDetailRefresh.disabled = false;
      }
    }
  }

  function bindOverviewEvents(container) {
    if (!container || typeof container.addEventListener !== 'function') return;
    if (container.dataset?.overviewDelegated === '1') return;
    if (container.dataset) container.dataset.overviewDelegated = '1';

    container.addEventListener('click', async (e) => {
      const actionEl =
        e.target?.closest?.('button[data-action]') ||
        e.target?.closest?.('[data-action]') ||
        (e.target?.dataset?.action ? e.target : null);
      if (actionEl) {
        const action = actionEl.dataset?.action || '';
        if (action === 'board-init-retry' || actionEl.id === 'btn-board-init-retry') {
          e.stopPropagation?.();
          if (actionEl.disabled) return;
          actionEl.disabled = true;
          const retryT = L();
          if (retryT.boardInitRetryingBtn) actionEl.textContent = retryT.boardInitRetryingBtn;
          Promise.resolve(refreshBoard(true)).finally(() => {
            const liveBtn =
              typeof document !== 'undefined' && typeof document.getElementById === 'function'
                ? document.getElementById('btn-board-init-retry')
                : null;
            if (liveBtn && liveBtn === actionEl) {
              liveBtn.disabled = false;
              liveBtn.textContent = L().boardInitRetryBtn;
            }
          });
          return;
        }
        if (action === 'batch-archive-worktrees' || actionEl.id === 'btn-batch-archive-worktrees') {
          e.stopPropagation?.();
          openBatchArchiveWorktreesModal({ triggerBtn: actionEl });
          return;
        }
        if (action === 'toggle-threads-section' || actionEl.id === 'btn-threads-toggle') {
          e.stopPropagation?.();
          const shouldRestoreFocus =
            typeof document !== 'undefined' && document.activeElement === actionEl;
          const curCollapsed =
            typeof threadsSectionCollapsed !== 'undefined'
              ? Boolean(threadsSectionCollapsed)
              : false;
          const nextCollapsed = !curCollapsed;
          if (typeof threadsSectionCollapsed !== 'undefined') {
            threadsSectionCollapsed = nextCollapsed;
          }
          if (typeof writeThreadsSectionCollapsedPref === 'function') {
            writeThreadsSectionCollapsedPref(nextCollapsed);
          }
          const sec =
            actionEl.closest?.('.o2-threads') ||
            container.querySelector?.('#o2-threads-section') ||
            container.querySelector?.('.o2-threads');
          sec?.classList?.toggle?.('collapsed', nextCollapsed);
          actionEl.setAttribute?.('aria-expanded', nextCollapsed ? 'false' : 'true');
          const listEl =
            sec?.querySelector?.('#o2-threads-list') ||
            sec?.querySelector?.('.o2-threads-list') ||
            container.querySelector?.('#o2-threads-list') ||
            container.querySelector?.('.o2-threads-list');
          if (listEl) listEl.hidden = nextCollapsed;
          if (!nextCollapsed) {
            const hasDirty =
              typeof threadsCardsDirty !== 'undefined' && Boolean(threadsCardsDirty);
            const hasExpandedList =
              typeof threadsCardsRenderedExpanded !== 'undefined'
                ? Boolean(threadsCardsRenderedExpanded)
                : true;
            const listEmpty = Boolean(
              listEl &&
                !(listEl.children && listEl.children.length > 0) &&
                !String(listEl.innerHTML || '').trim(),
            );
            const needsHydrate =
              typeof threadsCardsRenderedExpanded !== 'undefined' ? !hasExpandedList : listEmpty;
            if (
              typeof lastSnap !== 'undefined' &&
              lastSnap &&
              typeof renderBoard === 'function' &&
              (hasDirty || needsHydrate)
            ) {
              renderBoard(lastSnap);
            }
            if (shouldRestoreFocus) {
              const nextToggleBtn =
                container.querySelector?.('#btn-threads-toggle') ||
                (typeof document !== 'undefined'
                  ? document.getElementById('btn-threads-toggle')
                  : null);
              if (nextToggleBtn && typeof nextToggleBtn.focus === 'function') {
                try {
                  nextToggleBtn.focus({ preventScroll: true });
                } catch {
                  nextToggleBtn.focus();
                }
              }
            }
            if (typeof refreshRelativeTimeElements === 'function') {
              refreshRelativeTimeElements(container);
            }
            if (typeof refreshLiveThreadDurations === 'function') {
              refreshLiveThreadDurations();
            }
          }
          if (typeof syncLiveDurationTimer === 'function') {
            syncLiveDurationTimer();
          }
          return;
        }
        if (action === 'toggle-tasks') {
          tasksCardCollapsed = !tasksCardCollapsed;
          const card = container.querySelector?.('#tasks-progress-card');
          card?.classList?.toggle?.('collapsed', tasksCardCollapsed);
          return;
        }
        if (action === 'arch-load-more') {
          e.stopPropagation?.();
          const pageSize =
            typeof ARCHIVED_PAGE_SIZE === 'number' && ARCHIVED_PAGE_SIZE > 0
              ? ARCHIVED_PAGE_SIZE
              : 40;
          const prevLimit =
            typeof archivedVisibleLimit === 'number' && archivedVisibleLimit > 0
              ? archivedVisibleLimit
              : typeof renderArchivedPane === 'function' && renderArchivedPane._visLimit > 0
                ? renderArchivedPane._visLimit
                : pageSize;
          const nextLimit = prevLimit + pageSize;
          if (typeof archivedVisibleLimit === 'number') {
            archivedVisibleLimit = nextLimit;
          }
          if (typeof renderArchivedPane === 'function') {
            renderArchivedPane._visLimit = nextLimit;
          }
          const inlineArch = (lastSnap?.threads || cachedThreads || []).filter((x) => x && x.archived);
          const archived =
            inlineArch.length > 0
              ? inlineArch
              : typeof cachedArchivedThreads !== 'undefined' &&
                  (!lastSnap?.scopeKey || !cachedArchivedScopeKey || cachedArchivedScopeKey === String(lastSnap.scopeKey))
                ? cachedArchivedThreads
                : [];
          const activeFilter =
            typeof archivedFilterMode !== 'undefined' && archivedFilterMode === 'pending_worktree'
              ? 'pending_worktree'
              : 'all';
          const filtered =
            typeof filterArchivedThreads === 'function'
              ? filterArchivedThreads(archived, activeFilter)
              : archived;
          const hasExplicitArchivedCount =
            lastSnap?.archivedCount !== null &&
            lastSnap?.archivedCount !== undefined &&
            lastSnap?.archivedCount !== '' &&
            Number.isFinite(Number(lastSnap.archivedCount));
          const archCnt = hasExplicitArchivedCount
            ? Math.max(0, Number(lastSnap.archivedCount))
            : archived.length;
          const listNode = container.querySelector?.('.running-list');
          if (listNode && typeof listNode.insertAdjacentHTML === 'function') {
            const addedSlice = filtered.slice(prevLimit, nextLimit);
            if (addedSlice.length) {
              listNode.insertAdjacentHTML('beforeend', addedSlice.map(renderSwarmRow).join(''));
            }
            const remAfter = Math.max(0, filtered.length - nextLimit);
            const batchAfter = Math.min(pageSize, remAfter);
            const wrapEl = container.querySelector?.('.list-load-more-wrap');
            if (remAfter > 0) {
              const btnEl = wrapEl?.querySelector?.('#btn-arch-load-more');
              if (btnEl) {
                const lt = L();
                btnEl.textContent =
                  typeof lt.loadMoreArchived === 'function'
                    ? lt.loadMoreArchived(remAfter, batchAfter)
                    : `Load more (${batchAfter} of ${remAfter})`;
              }
            } else if (wrapEl && typeof wrapEl.remove === 'function') {
              wrapEl.remove();
            }
            const isPendingWt =
              typeof hasPendingCleanupWorktree === 'function'
                ? hasPendingCleanupWorktree
                : (th) =>
                    Boolean(
                      th &&
                        th.archived &&
                        String(th.worktreePath || '').trim() &&
                        th.git?.exists !== false,
                    );
            const pendingCount =
              activeFilter === 'pending_worktree'
                ? filtered.length
                : archived.filter(isPendingWt).length;
            const visibleAfter =
              filtered.length > nextLimit ? filtered.slice(0, nextLimit) : filtered;
            const syncedKey =
              typeof buildArchivedRenderKey === 'function'
                ? buildArchivedRenderKey({
                    archived,
                    filtered,
                    displayCount: archCnt,
                    snap: lastSnap,
                    activeFilter,
                    pendingCount,
                    visibleItems: visibleAfter,
                  })
                : '';
            if (typeof lastArchivedRenderKey !== 'undefined') lastArchivedRenderKey = syncedKey;
            if (typeof renderArchivedPane === 'function') {
              renderArchivedPane._renderKey = syncedKey;
            }
            return;
          }
          if (typeof renderArchivedPane === 'function') {
            renderArchivedPane._renderKey = '';
          }
          if (typeof lastArchivedRenderKey !== 'undefined') lastArchivedRenderKey = '';
          if (typeof renderArchivedPane === 'function') {
            renderArchivedPane(archived, archCnt, lastSnap);
          }
          return;
        }
        if (action === 'open-primary' || action === 'preview' || action === 'open-wt') {
          e.stopPropagation?.();
          openThreadDrawer(actionEl.dataset?.id);
          return;
        }
        if (action === 'popout') {
          e.stopPropagation?.();
          popoutThreadToMain(actionEl.dataset?.id);
          return;
        }
        if (action === 'fold-th') {
          e.stopPropagation?.();
          const tid = actionEl.dataset?.id;
          const card = actionEl.closest?.('.o2-th');
          if (!card || !tid) return;
          const nextOpen = !card.classList.contains('open');
          threadOpenState.set(tid, nextOpen);
          card.classList.toggle('open', nextOpen);
          actionEl.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
          return;
        }
        if (action === 'sync-th') { // button[data-action="sync-th"]
          e.stopPropagation?.();
          const tid = actionEl.dataset?.id;
          if (!tid) return;
          actionEl.disabled = true;
          actionEl.textContent = L().syncing;
          try {
            const res = await postApi(
              '/api/thread_sync_coord',
              '/api/thread_sync_coord_get',
              buildScopePayload({ threadId: tid }, { stripUnmatchedHostConv: true }),
              { timeoutMs: 0, allowGetFallback: false },
            );
            actionEl.textContent = res.ok && res.synced ? L().syncedOk : L().syncNone;
          } catch {
            actionEl.textContent = L().syncErr;
          }
          setTimeout(() => {
            actionEl.textContent = L().syncCoord;
            actionEl.disabled = false;
          }, 1600);
          return;
        }
        if (action === 'mark-read') {
          e.stopPropagation?.();
          const tid = actionEl.dataset?.id;
          actionEl.disabled = true;
          optimisticallyMarkThreadIdle(tid);
          flashToast(L().markedReadToast);
          await postApi(
            '/api/thread_mark_read',
            '/api/thread_mark_read_get',
            buildScopePayload({ threadId: tid }),
          );
          lastBoardKey = '';
          refreshBoard(true);
          return;
        }
        if (action === 'copy-wt') {
          e.stopPropagation?.();
          copyText(actionEl.dataset?.wt, L().copiedPath);
          return;
        }
        if (action === 'archive') {
          e.stopPropagation?.();
          const tid = actionEl.dataset?.id;
          const th =
            cachedThreads.find((x) => x.threadId === tid) ||
            (typeof cachedArchivedThreads !== 'undefined'
              ? cachedArchivedThreads.find((x) => x.threadId === tid)
              : null) || {
              threadId: tid,
              title: tid,
              worktreePath: actionEl.dataset?.wt === '1' ? 'worktree' : '',
            };
          requestArchiveThread(th, { triggerBtn: actionEl });
          return;
        }
        if (action === 'clean-wt') {
          e.stopPropagation?.();
          const tid = actionEl.dataset?.id;
          const th =
            cachedThreads.find((x) => x.threadId === tid) ||
            (typeof cachedArchivedThreads !== 'undefined'
              ? cachedArchivedThreads.find((x) => x.threadId === tid)
              : null);
          if (th && th.worktreePath) {
            requestCleanWorktree(th, { triggerBtn: actionEl });
          }
          return;
        }
        if (action === 'wd-wake') {
          e.stopPropagation?.();
          const tid = actionEl.dataset?.id;
          if (tid) runWatchdogManualPatrol({ threadId: tid, wakeCheck: true, triggerBtn: actionEl });
          return;
        }
        if (action === 'wd-snooze') {
          e.stopPropagation?.();
          const tid = actionEl.dataset?.id;
          if (tid) runWatchdogThreadSnooze(tid, { clear: false, triggerBtn: actionEl });
          return;
        }
        if (action === 'wd-unsnooze') {
          e.stopPropagation?.();
          const tid = actionEl.dataset?.id;
          if (tid) runWatchdogThreadSnooze(tid, { clear: true, triggerBtn: actionEl });
          return;
        }
      }

      const row = e.target?.closest?.('.qrow');
      if (row && row.dataset?.tid) {
        openThreadDrawer(row.dataset.tid);
        return;
      }

      const card = e.target?.closest?.('.o2-th');
      if (card && card.dataset?.thCard) {
        if (
          e.target?.closest?.('.o2-fold-btn') ||
          e.target?.closest?.('.o2-th-actions') ||
          e.target?.closest?.('.o2-stall-acts')
        ) {
          return;
        }
        openThreadDrawer(card.dataset.thCard);
      }
    });
  }

  function renderWorktreeCard(th) {
    const t = L();
    const rawLocalId = String(th.localId || th.displayId || '').trim();
    const displayId = /^thr-\d+$/i.test(rawLocalId)
      ? rawLocalId.toLowerCase()
      : th.threadId && !/^pt-[a-f0-9]+-/i.test(String(th.threadId))
        ? String(th.threadId)
        : Number(th.projectSeq) > 0
          ? `thr-${String(Number(th.projectSeq)).padStart(3, '0')}`
          : rawLocalId || String(th.threadId || '');
    const branchText = th.git?.branch || th.branch || 'worktree';
    const pills = [
      ...(displayId
        ? [`<span class="tid-pill" title="${esc(displayId)}" data-thread-id="${esc(th.threadId || '')}">${esc(displayId)}</span>`]
        : []),
      `<span class="branch-pill">${ICONS.branch} <span>${esc(branchText)}</span></span>`,
    ];
    const isCherryPicked = Boolean(th.git?.merged && th.git?.mergeMethod === 'cherry-pick');
    const isMerged =
      typeof th.git?.merged === 'boolean' ? th.git.merged : (Number(th.git?.aheadCount) || 0) === 0;
    if (th.git?.aheadCount > 0) {
      if (isCherryPicked) {
        pills.push(`<span class="wt-pill">${esc(t.wtCherryPicked)}</span>`);
      } else if (!isMerged) {
        pills.push(`<span class="commit-pill">${esc(t.subCommits(th.git.aheadCount))}</span>`);
      }
    }
    if (th.git?.dirtyCount > 0) {
      pills.push(`<span class="dirty-pill">${esc(t.subDirty(th.git.dirtyCount))}</span>`);
    } else if (th.git && isMerged && !isCherryPicked) {
      pills.push(`<span class="wt-pill">${esc(t.wtClean)}</span>`);
    }
    if (th.git?.lastCommit) {
      pills.push(
        `<span class="wt-pill" title="${esc(th.git.lastCommit)}">${esc(th.git.lastCommit.slice(0, 34))}</span>`,
      );
    }

    return `
      <div class="wt-card">
        <div class="wt-card-main">
          <div class="wt-card-title" title="${esc(th.title)}">${esc(th.title)}</div>
          <div class="wt-card-meta">${pills.join('')}</div>
        </div>
        <div class="chat-hdr-right">
          <button type="button" class="row-act" data-action="copy-wt" data-wt="${esc(th.worktreePath)}" title="${esc(th.worktreePath)}">
            ${ICONS.folder}
            <span>${esc(t.actCopyPath)}</span>
          </button>
          ${
            th.conversationId
              ? `<button type="button" class="row-act" data-action="popout" data-id="${esc(th.threadId)}" title="${esc(t.popoutTip)}">
                  <span>${esc(t.actPopoutMain)}</span>
                </button>`
              : ''
          }
          <button type="button" class="row-act act-primary" data-action="open-wt" data-id="${esc(th.threadId)}">
            <span>${esc(t.actOpenThread)}</span>
          </button>
        </div>
      </div>
    `;
  }

  function stripCoordinatorPrefix(raw) {
    return String(raw || '').replace(/^(?:\[Coordinator\]\s*)+/i, '').trim();
  }

  function resolveBoardHeaderDisplay(snap) {
    const t = L();
    const c = snap?.coordinator || null;
    const hasCoord = Boolean(c && c.conversationId);
    const projectName = String(snap?.projectName || c?.projectName || '').trim();
    const fullPath = String(
      snap?.workspacePath || c?.repoRoot || c?.workspacePath || workspace || '',
    ).trim();
    const workspaceName =
      String(snap?.workspaceName || '').trim() ||
      (fullPath ? fullPath.split(/[\\/]/).filter(Boolean).pop() : '');
    const coordLabel = stripCoordinatorPrefix(c?.title || '');
    const scopeTitle =
      projectName ||
      String(snap?.scopeTitle || '').trim() ||
      workspaceName ||
      String(snap?.projectLabel || '').trim();

    const panelTitle = projectName || workspaceName || scopeTitle || t.panelTitle;
    const panelTooltip =
      projectName && fullPath
        ? `${projectName} — ${fullPath}`
        : fullPath || projectName || panelTitle;

    const goalTitle = hasCoord
      ? workspaceName || coordLabel || scopeTitle || t.defaultProjTitle
      : scopeTitle || t.defaultProjTitle;
    const goalTooltip = fullPath || goalTitle;

    return {
      projectName,
      workspaceName,
      fullPath,
      scopeTitle,
      panelTitle,
      panelTooltip,
      goalTitle,
      goalTooltip,
    };
  }

  /**
   * Build semantic status chips HTML and plain-text fallback for #goal-sub.
   */
  function renderGoalSummary(waitingCount, workingCount, idleCount) {
    const t = L();
    const stats = t.triageStats || {};
    const w = Math.max(0, Number(waitingCount) || 0);
    const r = Math.max(0, Number(workingCount) || 0);
    const i = Math.max(0, Number(idleCount) || 0);
    const entries = [
      { tone: 'waiting', count: w, label: stats.waiting },
      { tone: 'working', count: r, label: stats.working },
      { tone: 'idle', count: i, label: stats.idle },
    ].filter((item) => item.count > 0 && item.label);

    if (!entries.length) {
      const emptyText = stats.empty || t.triageSummary(0, 0, 0);
      return {
        isEmpty: true,
        text: emptyText,
        html: `<span class="goal-sub-empty">${esc(emptyText)}</span>`,
      };
    }

    const sep = stats.joinSep || (curLocale === 'en' ? ', ' : '，');
    const text = entries.map((e) => `${e.count} ${e.label}`).join(sep);
    const html = entries
      .map(
        (e) =>
          `<span class="goal-stat-chip is-${e.tone}" data-stat="${e.tone}">` +
          `<span class="goal-stat-dot" aria-hidden="true"></span>` +
          `<span class="goal-stat-num">${e.count}</span>` +
          `<span class="goal-stat-lbl">${esc(e.label)}</span>` +
          `</span>`,
      )
      .join('');
    return { isEmpty: false, text, html };
  }

  function hasPendingCleanupWorktree(th) {
    return Boolean(
      th &&
        th.archived &&
        String(th.worktreePath || '').trim() &&
        th.git?.exists !== false,
    );
  }

  function filterArchivedThreads(archivedList, mode = archivedFilterMode) {
    const list = Array.isArray(archivedList) ? archivedList : [];
    if (mode === 'pending_worktree') {
      return list.filter(hasPendingCleanupWorktree);
    }
    return list;
  }

  function syncArchivedFilterBar(totalArchivedCount, pendingCount, activeFilter = archivedFilterMode) {
    const t = L();
    const filterBar = document.getElementById('archived-filter-bar');
    const subheadEl = document.getElementById('archived-subhead');
    const btnAll = document.getElementById('btn-arch-filter-all');
    const btnWt = document.getElementById('btn-arch-filter-wt');
    const lblAll = document.getElementById('lbl-arch-filter-all');
    const lblWt = document.getElementById('lbl-arch-filter-wt');
    const cntWt = document.getElementById('cnt-arch-pending-wt');

    if (subheadEl) {
      subheadEl.textContent = t.subheadArchived(totalArchivedCount);
    }
    if (filterBar && typeof filterBar.setAttribute === 'function') {
      filterBar.setAttribute('aria-label', t.archivedFilterLabel);
    }
    if (lblAll) lblAll.textContent = t.archivedFilterAll;
    if (lblWt) lblWt.textContent = t.archivedFilterPendingWt;
    if (cntWt) {
      cntWt.textContent = String(pendingCount);
      cntWt.classList?.toggle?.('is-warn', pendingCount > 0);
    }
    if (btnAll) {
      const isAll = activeFilter !== 'pending_worktree';
      btnAll.classList?.toggle?.('active', isAll);
      btnAll.setAttribute?.('aria-selected', isAll ? 'true' : 'false');
      btnAll.title = t.archivedFilterAllTip(totalArchivedCount);
    }
    if (btnWt) {
      const isPending = activeFilter === 'pending_worktree';
      btnWt.classList?.toggle?.('active', isPending);
      btnWt.classList?.toggle?.('has-pending', pendingCount > 0);
      btnWt.setAttribute?.('aria-selected', isPending ? 'true' : 'false');
      btnWt.title = t.archivedFilterPendingTip(pendingCount);
    }
  }

  function bindArchivedFilterEvents(root = document) {
    const filterBar = root?.getElementById
      ? root.getElementById('archived-filter-bar')
      : root?.querySelector?.('#archived-filter-bar');
    if (!filterBar || filterBar.dataset?.boundArchFilter === '1') return;
    if (filterBar.dataset) filterBar.dataset.boundArchFilter = '1';
    filterBar.addEventListener('click', (e) => {
      const btn =
        e.target?.closest?.('button[data-arch-filter]') ||
        (e.target?.dataset?.archFilter ? e.target : null);
      if (!btn) return;
      e.stopPropagation?.();
      setArchivedFilterMode(btn.dataset.archFilter);
    });
    filterBar.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const buttons = [...(filterBar.querySelectorAll?.('button[data-arch-filter]') || [])];
      if (buttons.length < 2) return;
      const curIdx = buttons.findIndex(
        (b) => b === document.activeElement || b.dataset?.archFilter === archivedFilterMode,
      );
      const delta = e.key === 'ArrowRight' ? 1 : -1;
      const nextBtn = buttons[(Math.max(0, curIdx) + delta + buttons.length) % buttons.length];
      if (!nextBtn) return;
      e.preventDefault();
      nextBtn.focus?.();
      setArchivedFilterMode(nextBtn.dataset.archFilter);
    });
  }

  function setArchivedFilterMode(nextMode) {
    const normalized = nextMode === 'pending_worktree' ? 'pending_worktree' : 'all';
    if (archivedFilterMode === normalized) return false;
    archivedFilterMode = normalized;
    lastBoardKey = '';
    if (typeof lastArchivedRenderKey !== 'undefined') lastArchivedRenderKey = '';
    const resetPageSize =
      typeof ARCHIVED_PAGE_SIZE === 'number' && ARCHIVED_PAGE_SIZE > 0
        ? ARCHIVED_PAGE_SIZE
        : 40;
    if (typeof archivedVisibleLimit !== 'undefined') {
      archivedVisibleLimit = resetPageSize;
    }
    if (typeof renderArchivedPane === 'function') {
      renderArchivedPane._visLimit = resetPageSize;
      renderArchivedPane._renderKey = '';
    }
    const inlineArch = (lastSnap?.threads || cachedThreads || []).filter((x) => x && x.archived);
    const archived =
      inlineArch.length > 0
        ? inlineArch
        : typeof cachedArchivedThreads !== 'undefined' &&
            (!lastSnap?.scopeKey || !cachedArchivedScopeKey || cachedArchivedScopeKey === String(lastSnap.scopeKey))
          ? cachedArchivedThreads
          : [];
    if (typeof renderArchivedPane === 'function') {
      const archCnt =
        lastSnap?.archivedCount !== null &&
        lastSnap?.archivedCount !== undefined &&
        lastSnap?.archivedCount !== '' &&
        Number.isFinite(Number(lastSnap.archivedCount))
          ? Math.max(0, Number(lastSnap.archivedCount))
          : archived.length;
      renderArchivedPane(archived, archCnt, lastSnap);
    } else if (lastSnap) {
      renderBoard(lastSnap);
    }
    return true;
  }

  function renderArchivedPane(archivedList, archivedCount, snap = lastSnap) {
    const t = L();
    const archived = Array.isArray(archivedList) ? archivedList : [];
    const archEmptyEl = document.getElementById('archived-empty');
    const archCardEl = document.getElementById('archived-card');
    const archEl = document.getElementById('archived-list');
    if (!archEl) return;

    const hasExplicitArchivedCount =
      archivedCount !== null &&
      archivedCount !== undefined &&
      archivedCount !== '' &&
      Number.isFinite(Number(archivedCount));
    const displayCount = hasExplicitArchivedCount
      ? Math.max(0, Number(archivedCount))
      : archived.length;
    const isLoadedForScope = Boolean(
      archived.length > 0 ||
        displayCount === 0 ||
        (typeof cachedArchivedLoaded !== 'undefined' &&
          cachedArchivedLoaded &&
          cachedArchivedScopeKey === String(snap?.scopeKey || '')),
    );
    const activeFilter =
      typeof archivedFilterMode !== 'undefined' && archivedFilterMode === 'pending_worktree'
        ? 'pending_worktree'
        : 'all';

    if (!isLoadedForScope && displayCount > 0) {
      const loadingKey = `loading:${curLocale}:${snap?.scopeKey || ''}:${displayCount}`;
      if (typeof lastArchivedRenderKey !== 'undefined' && lastArchivedRenderKey === loadingKey) {
        return;
      }
      if (typeof lastArchivedRenderKey !== 'undefined') lastArchivedRenderKey = loadingKey;
      if (archCardEl) {
        if (archEmptyEl) {
          archEmptyEl.hidden = false;
          archEmptyEl.textContent = t.loadingArchived || t.loadingChat;
        }
        archCardEl.hidden = true;
        archEl.innerHTML = '';
        if (typeof syncArchivedFilterBar === 'function') {
          syncArchivedFilterBar(displayCount, 0, activeFilter);
        }
      } else {
        archEl.innerHTML = `<div class="empty">${esc(t.loadingArchived || t.loadingChat)}</div>`;
      }
      return;
    }

    const isPendingWt =
      typeof hasPendingCleanupWorktree === 'function'
        ? hasPendingCleanupWorktree
        : (th) =>
            Boolean(
              th &&
                th.archived &&
                String(th.worktreePath || '').trim() &&
                th.git?.exists !== false,
            );
    const pendingThreads = archived.filter(isPendingWt);
    const pendingCount = pendingThreads.length;
    const filtered = activeFilter === 'pending_worktree' ? pendingThreads : archived;
    const pageSize =
      typeof ARCHIVED_PAGE_SIZE === 'number' && ARCHIVED_PAGE_SIZE > 0
        ? ARCHIVED_PAGE_SIZE
        : 40;
    const visLimit =
      typeof archivedVisibleLimit === 'number' && archivedVisibleLimit > 0
        ? archivedVisibleLimit
        : renderArchivedPane._visLimit > 0
          ? renderArchivedPane._visLimit
          : pageSize;
    const visibleItems =
      filtered.length > visLimit ? filtered.slice(0, visLimit) : filtered;
    const remainingCount = Math.max(0, filtered.length - visibleItems.length);
    const nextBatchCount = Math.min(pageSize, remainingCount);

    const nextKey = buildArchivedRenderKey({
      archived,
      filtered,
      displayCount,
      snap,
      activeFilter,
      pendingCount,
      visibleItems,
    });
    const prevArchKey =
      typeof lastArchivedRenderKey !== 'undefined'
        ? lastArchivedRenderKey
        : renderArchivedPane._renderKey || '';
    if (nextKey === prevArchKey) {
      return;
    }
    if (typeof lastArchivedRenderKey !== 'undefined') {
      lastArchivedRenderKey = nextKey;
    }
    renderArchivedPane._renderKey = nextKey;

    const loadMoreHtml =
      remainingCount > 0
        ? `<div class="list-load-more-wrap"><button type="button" id="btn-arch-load-more" class="btn-list-load-more" data-action="arch-load-more">${esc(
            typeof t.loadMoreArchived === 'function'
              ? t.loadMoreArchived(remainingCount, nextBatchCount)
              : `Load more (${nextBatchCount} of ${remainingCount})`,
          )}</button></div>`
        : '';

    if (archCardEl) {
      if (!archived.length) {
        if (typeof archivedVisibleLimit !== 'undefined') archivedVisibleLimit = pageSize;
        renderArchivedPane._visLimit = pageSize;
        if (archEmptyEl) {
          archEmptyEl.hidden = false;
          archEmptyEl.textContent = t.emptyArchived;
        }
        archCardEl.hidden = true;
        archEl.innerHTML = '';
        if (typeof syncArchivedFilterBar === 'function') {
          syncArchivedFilterBar(0, 0, activeFilter);
        }
        return;
      }

      if (archEmptyEl) {
        archEmptyEl.hidden = true;
        archEmptyEl.textContent = '';
      }
      archCardEl.hidden = false;
      if (typeof syncArchivedFilterBar === 'function') {
        syncArchivedFilterBar(archived.length, pendingCount, activeFilter);
      }
      if (!filtered.length) {
        archEl.innerHTML = `<div class="empty archived-filter-empty">${esc(t.emptyArchivedPendingWt)}</div>`;
      } else {
        archEl.innerHTML = `<div class="running-list">${visibleItems.map(renderSwarmRow).join('')}</div>${loadMoreHtml}`;
        bindOverviewEvents(archEl);
      }
      return;
    }

    if (!archived.length) {
      if (typeof archivedVisibleLimit !== 'undefined') archivedVisibleLimit = pageSize;
      renderArchivedPane._visLimit = pageSize;
      archEl.innerHTML = `<div class="empty">${esc(t.emptyArchived)}</div>`;
    } else {
      const listHtml = !filtered.length
        ? `<div class="empty archived-filter-empty">${esc(t.emptyArchivedPendingWt)}</div>`
        : `<div class="running-list">${visibleItems.map(renderSwarmRow).join('')}</div>${loadMoreHtml}`;
      archEl.innerHTML = `
        <div class="pt-card archived-card">
          <div class="archived-card-hdr">
            <div class="tasks-subhead archived-subhead">${esc(t.subheadArchived(archived.length))}</div>
            <div id="archived-filter-bar" class="archived-filter-bar" role="tablist" aria-label="${esc(t.archivedFilterLabel)}">
              <button type="button" role="tab" id="btn-arch-filter-all" class="arch-filter-btn${activeFilter === 'all' ? ' active' : ''}" data-arch-filter="all" aria-selected="${activeFilter === 'all' ? 'true' : 'false'}" title="${esc(t.archivedFilterAllTip(archived.length))}">
                <span id="lbl-arch-filter-all" class="arch-filter-lbl">${esc(t.archivedFilterAll)}</span>
              </button>
              <button type="button" role="tab" id="btn-arch-filter-wt" class="arch-filter-btn${activeFilter === 'pending_worktree' ? ' active' : ''}${pendingCount > 0 ? ' has-pending' : ''}" data-arch-filter="pending_worktree" aria-selected="${activeFilter === 'pending_worktree' ? 'true' : 'false'}" title="${esc(t.archivedFilterPendingTip(pendingCount))}">
                <span id="lbl-arch-filter-wt" class="arch-filter-lbl">${esc(t.archivedFilterPendingWt)}</span>
                <span id="cnt-arch-pending-wt" class="arch-filter-count tabular${pendingCount > 0 ? ' is-warn' : ''}">${pendingCount}</span>
              </button>
            </div>
          </div>
          ${listHtml}
        </div>
      `;
      if (typeof bindArchivedFilterEvents === 'function') {
        bindArchivedFilterEvents(archEl);
      }
      if (filtered.length) bindOverviewEvents(archEl);
    }
  }

  function buildArchivedRenderKey({
    archived,
    filtered = null,
    displayCount = 0,
    snap = lastSnap,
    activeFilter = 'all',
    pendingCount = 0,
    visibleItems = [],
  } = {}) {
    const effectiveDigest = String(
      snap?.archivedDigest ||
        (typeof cachedArchivedDigest !== 'undefined' ? cachedArchivedDigest : ''),
    ).trim();
    // O(1) signature when backend archivedDigest is present; bounded visible-slice signature fallback otherwise
    let listFingerprint = effectiveDigest;
    if (!listFingerprint) {
      const archivedArr = Array.isArray(archived) ? archived : [];
      const visArr = Array.isArray(visibleItems) ? visibleItems : [];
      const activeMode = activeFilter === 'pending_worktree' ? 'pending_worktree' : 'all';
      const filteredArr = Array.isArray(filtered)
        ? filtered
        : activeMode === 'pending_worktree'
          ? archivedArr.filter(
              typeof hasPendingCleanupWorktree === 'function'
                ? hasPendingCleanupWorktree
                : (th) =>
                    Boolean(
                      th &&
                        th.archived &&
                        String(th.worktreePath || '').trim() &&
                        th.git?.exists !== false,
                    ),
            )
          : archivedArr;
      const head = filteredArr[0];
      const tail = filteredArr[filteredArr.length - 1];
      listFingerprint = JSON.stringify({
        totalLen: archivedArr.length,
        filteredLen: filteredArr.length,
        head: head ? [head.threadId, head.updatedAt || ''] : null,
        tail: tail
          ? [tail.threadId, tail.updatedAt || '', tail.worktreePath || '', tail.git?.exists !== false]
          : null,
        vis: visArr.map((x) => [
          x.threadId,
          x.localId || '',
          x.projectSeq || 0,
          x.title || '',
          x.branch || '',
          x.lastSummary || '',
          x.completionSummary || '',
          x.worktreePath || '',
          x.git?.exists !== false,
          x.git?.lastCommit || '',
          x.git?.aheadCount || 0,
          x.git?.dirtyCount || 0,
          Boolean(x.git?.merged),
          x.git?.mergeMethod || '',
          x.pushedToCoordinatorAt || '',
          x.notifiedCoordinatorAt || '',
          x.modelDisplayName || '',
          x.usage?.totalTokens || 0,
          x.duration?.totalMs ?? '',
          x.duration?.frozenAt || '',
          x.bucket || '',
        ]),
      });
    }

    return JSON.stringify({
      locale: curLocale,
      scopeKey: String(snap?.scopeKey || ''),
      hostConvId: typeof getHostConvId === 'function' ? getHostConvId() : '',
      manualPopoutConvId: typeof manualPopoutConvId !== 'undefined' ? manualPopoutConvId : '',
      displayCount,
      archivedLen: Array.isArray(archived) ? archived.length : 0,
      activeFilter,
      pendingCount,
      visibleCount: Array.isArray(visibleItems) ? visibleItems.length : 0,
      listFingerprint,
    });
  }

  function clearBoardInitErrorCard() {
    if (typeof boardInitErrorActive !== 'undefined') boardInitErrorActive = false;
    if (typeof boardInitErrorMessage !== 'undefined') boardInitErrorMessage = '';
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const cardsEl = document.getElementById('threads-cards');
    if (!cardsEl) return;
    if (cardsEl.dataset?.initError === '1') {
      delete cardsEl.dataset.initError;
      if (!lastSnap) cardsEl.innerHTML = '';
    }
  }

  function renderBoardInitErrorCard(errMessage = '') {
    const cleanMsg = String(errMessage || '').trim().slice(0, 180);
    if (typeof boardInitErrorActive !== 'undefined') boardInitErrorActive = true;
    if (typeof boardInitErrorMessage !== 'undefined') boardInitErrorMessage = cleanMsg;
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const cardsEl = document.getElementById('threads-cards');
    if (!cardsEl) return;
    const t = L();
    const reasonText = cleanMsg || t.boardInitErrFallback;
    if (cardsEl.dataset) cardsEl.dataset.initError = '1';
    cardsEl.innerHTML = `
      <div id="board-init-error-card" class="pt-card board-init-error-card" role="alert">
        <div class="board-init-error-head">
          <span class="board-init-error-dot" aria-hidden="true"></span>
          <span class="board-init-error-title">${esc(t.boardInitErrTitle)}</span>
        </div>
        <p class="board-init-error-desc">${esc(t.boardInitErrDesc)}</p>
        <div class="board-init-error-reason">${esc(t.boardInitErrReasonLabel(reasonText))}</div>
        <div class="board-init-error-actions">
          <button type="button" id="btn-board-init-retry" class="btn-solid btn-xs" data-action="board-init-retry">${esc(t.boardInitRetryBtn)}</button>
        </div>
      </div>
    `;
    if (typeof bindOverviewEvents === 'function') {
      bindOverviewEvents(cardsEl);
    }
  }

  function renderBoard(snap) {
    lastSnap = snap;
    if (typeof boardInitErrorActive !== 'undefined') boardInitErrorActive = false;
    if (typeof boardInitErrorMessage !== 'undefined') boardInitErrorMessage = '';
    const initErrCardsEl =
      typeof document !== 'undefined' && typeof document.getElementById === 'function'
        ? document.getElementById('threads-cards')
        : null;
    if (initErrCardsEl?.dataset?.initError === '1') {
      delete initErrCardsEl.dataset.initError;
      if (typeof lastThreadsCardsRenderKey !== 'undefined') lastThreadsCardsRenderKey = '';
    }
    const t = L();
    const c = snap.coordinator;
    const bindBtn = document.getElementById('btn-bind');
    const hasCoord = Boolean(c && c.conversationId);
    bindBtn.hidden = hasCoord;
    updateCoordinatorControls();
    renderBoardWatchdogChip(snap);
    if (typeof renderMigrationTransitionBanner === 'function') {
      renderMigrationTransitionBanner(snap);
    }

    const headerMeta = resolveBoardHeaderDisplay(snap);

    // Sync dispatch thread mode availability based on snap.hasGitRepo
    const branchIn = document.getElementById('f-branch');
    const hasGit = snap.hasGitRepo !== false;
    if (!hasGit) {
      if (dispatchThreadMode === 'worktree') {
        dispatchThreadMode = 'readonly';
      }
      if (branchIn) branchIn.value = '';
    } else if (lastHasGitRepo !== true && dispatchThreadMode !== 'review') {
      dispatchThreadMode = 'worktree';
    }
    lastHasGitRepo = hasGit;
    if (typeof isDispatchDrawerOpen === 'function' ? isDispatchDrawerOpen() : false) {
      populateDispatchModelSelect({ onlyIfChanged: true });
    } else if (typeof dispatchModelSelectDirty !== 'undefined') {
      dispatchModelSelectDirty = true;
    }

    const allThreads = snap.threads || [];
    cachedThreads = allThreads;

    const snapScopeKey = String(snap?.scopeKey || '');
    const active = allThreads.filter((x) => !x.archived);
    const inlineArchived = allThreads.filter((x) => x.archived);
    const activeIds = new Set(active.map((x) => x.threadId).filter(Boolean));
    const hasServerArchivedCount =
      snap?.archivedCount !== null &&
      snap?.archivedCount !== undefined &&
      snap?.archivedCount !== '' &&
      Number.isFinite(Number(snap.archivedCount));
    const serverArchivedCount = hasServerArchivedCount
      ? Math.max(0, Number(snap.archivedCount))
      : null;
    const nextArchivedDigest = String(snap?.archivedDigest || '');
    if (inlineArchived.length > 0 && typeof cachedArchivedThreads !== 'undefined') {
      cachedArchivedThreads = inlineArchived;
      cachedArchivedScopeKey = snapScopeKey;
      cachedArchivedDigest = nextArchivedDigest || cachedArchivedDigest || '';
      cachedArchivedLoaded = true;
    } else if (typeof cachedArchivedThreads !== 'undefined') {
      if (serverArchivedCount === 0) {
        cachedArchivedThreads = [];
        cachedArchivedScopeKey = snapScopeKey;
        cachedArchivedDigest = nextArchivedDigest;
        cachedArchivedLoaded = true;
      } else {
        if (cachedArchivedScopeKey !== snapScopeKey || cachedArchivedDigest !== nextArchivedDigest) {
          cachedArchivedLoaded = false;
        }
        if (cachedArchivedScopeKey === snapScopeKey && cachedArchivedThreads.length > 0 && activeIds.size > 0) {
          cachedArchivedThreads = cachedArchivedThreads.filter(
            (x) => x && x.threadId && !activeIds.has(x.threadId),
          );
        }
      }
    }
    const archived =
      inlineArchived.length > 0
        ? inlineArchived
        : typeof cachedArchivedThreads !== 'undefined' && cachedArchivedScopeKey === snapScopeKey
          ? cachedArchivedThreads
          : [];
    const archivedCount = serverArchivedCount !== null ? serverArchivedCount : archived.length;
    const waiting = active.filter((x) => x.bucket === 'waiting');
    const working = active.filter((x) => x.bucket === 'working');
    const idle = active.filter((x) => x.bucket === 'idle');
    const wtThreads = active.filter((x) => x.worktreePath);

    // Header title, tab counts/badges & Card A Goal Summary Card (independent render signature)
    const topicCount = Number.isFinite(Number(snap?.memory?.topicsCount))
      ? Number(snap.memory.topicsCount)
      : Array.isArray(snap?.memory?.topics)
        ? snap.memory.topics.length
        : Array.isArray(memorySnapshot?.topics)
          ? memorySnapshot.topics.length
          : 0;
    const libraryBadgeCount = wtThreads.length + topicCount;
    const otherRunning = working.filter((x) => x.threadId !== openThreadId).length;
    const nextHeaderKey = JSON.stringify([
      curLocale,
      snapScopeKey,
      hasCoord,
      headerMeta.panelTitle,
      headerMeta.panelTooltip,
      headerMeta.goalTitle,
      headerMeta.goalTooltip,
      waiting.length,
      working.length,
      idle.length,
      active.length,
      libraryBadgeCount,
      archivedCount,
      sortMode,
      otherRunning,
    ]);
    const goalSubEl = document.getElementById('goal-sub');
    const hasHeaderCache = typeof lastBoardHeaderKey !== 'undefined';
    const shouldRenderHeader =
      !hasHeaderCache ||
      lastBoardHeaderKey !== nextHeaderKey ||
      !goalSubEl ||
      !goalSubEl.innerHTML;
    if (shouldRenderHeader) {
      if (hasHeaderCache) lastBoardHeaderKey = nextHeaderKey;
      const panelTitleEl = document.getElementById('panel-title');
      panelTitleEl.textContent = headerMeta.panelTitle;
      panelTitleEl.title = headerMeta.panelTooltip;
      document.getElementById('badge-waiting').textContent =
        waiting.length > 0 ? String(waiting.length) : '';
      document.getElementById('cnt-threads').textContent =
        active.length > 0 ? String(active.length) : '';
      document.getElementById('cnt-library').textContent =
        libraryBadgeCount > 0 ? String(libraryBadgeCount) : '';
      document.getElementById('cnt-archived').textContent =
        archivedCount > 0 ? String(archivedCount) : '';

      document.getElementById('goal-kicker-text').textContent = hasCoord
        ? t.kickerCoord
        : t.kickerProject;
      const goalTitleEl = document.getElementById('goal-title');
      goalTitleEl.textContent = headerMeta.goalTitle;
      goalTitleEl.title = headerMeta.goalTooltip;
      if (goalSubEl) {
        const goalSummary =
          typeof renderGoalSummary === 'function'
            ? renderGoalSummary(waiting.length, working.length, idle.length)
            : { html: '', text: '', isEmpty: true };
        goalSubEl.classList.toggle('is-empty', goalSummary.isEmpty);
        goalSubEl.innerHTML = goalSummary.html;
        if (typeof goalSubEl.setAttribute === 'function') {
          goalSubEl.setAttribute('aria-label', goalSummary.text);
        }
      }

      const sortBtn = document.getElementById('btn-sort');
      sortBtn.hidden = active.length < 2;
      document.getElementById('lbl-sort').textContent =
        sortMode === 'priority' ? t.sortPriority : t.sortRecent;

      const badgeEl = document.getElementById('other-running-badge');
      if (badgeEl) badgeEl.textContent = otherRunning > 0 ? `${otherRunning}` : '';
    }

    // 0. Pinned Pending Decisions panel (above Running section; zero footprint when empty)
    const decisions = Array.isArray(snap.decisions) ? snap.decisions : [];
    const decisionThreadIds = new Set(
      decisions.map((d) => String(d?.threadId || '').trim()).filter(Boolean),
    );
    renderDecisionsPanel(decisions);

    // 1. Threads Pane (independent signature; skip rebuilding while viewing Archived/Library)
    const activeBoardTab = typeof currentTab !== 'undefined' ? currentTab : 'threads';
    const cardsEl = document.getElementById('threads-cards');
    const hostConvIdForCards = typeof getHostConvId === 'function' ? getHostConvId() : '';
    const manualPopForCards = typeof manualPopoutConvId !== 'undefined' ? manualPopoutConvId : '';
    const nextCardsKey = JSON.stringify({
      locale: curLocale,
      scopeKey: snapScopeKey,
      sortMode,
      hostConvId: hostConvIdForCards,
      manualPopoutConvId: manualPopForCards,
      hasCoord,
      batchCap:
        typeof supportsBatchArchiveWorktrees === 'function' && supportsBatchArchiveWorktrees(),
      wdCap: typeof serverCapabilities !== 'undefined' && serverCapabilities.has('watchdog_patrol'),
      wdSnoozeMin: Number(snap?.watchdog?.defaultSnoozeMin) || 30,
      decIds: [...decisionThreadIds].sort(),
      openStates: active.map((x) =>
        typeof threadOpenState !== 'undefined' && threadOpenState.has(x.threadId)
          ? threadOpenState.get(x.threadId)
          : x.bucket === 'working' || x.bucket === 'waiting',
      ),
      active: active.map((x) => [
        x.threadId,
        x.localId || '',
        x.projectSeq || 0,
        x.title || '',
        x.bucket || '',
        x.waitingReason || '',
        x.activeTool || '',
        x.activeToolObj?.category || '',
        x.activeToolObj?.target || '',
        x.stepsProgress?.done || 0,
        x.stepsProgress?.total || 0,
        Array.isArray(x.stepsList) ? x.stepsList.map((s) => `${s.status}:${s.title}`) : null,
        x.toolStepCount || 0,
        x.updatedAt || '',
        x.createdAt || '',
        x.branch || '',
        x.worktreePath || '',
        x.pushedToCoordinatorAt || '',
        x.notifiedCoordinatorAt || '',
        x.modelDisplayName || x.resolvedModel || x.model || '',
        x.usage?.totalTokens || 0,
        x.usage?.contextTokens || 0,
        x.usage?.compactPercent ?? '',
        x.usage?.compactCount || 0,
        x.duration?.totalMs ?? '',
        x.duration?.completedMs ?? '',
        x.duration?.activeRunStartedAt || '',
        x.duration?.turns || 0,
        x.git?.aheadCount || 0,
        x.git?.dirtyCount || 0,
        Boolean(x.git?.merged),
        x.git?.mergeMethod || '',
        x.watchdog?.stalled ? 1 : 0,
        x.watchdog?.stalledDurationMs || 0,
        x.watchdog?.pendingDelivery ? 1 : 0,
        x.watchdog?.snoozed ? 1 : 0,
        x.watchdog?.snoozedUntil || '',
        Boolean(x.codex?.abnormalExit),
        x.codex?.lastError || '',
        Boolean(x.canceledAt),
      ]),
    });
    const nextOverviewTopKey = JSON.stringify({
      locale: curLocale,
      scopeKey: snapScopeKey,
      sortMode,
      hostConvId: hostConvIdForCards,
      manualPopoutConvId: manualPopForCards,
      active: active.map((x) => [
        x.threadId,
        x.localId || '',
        x.displayId || '',
        x.projectSeq || 0,
        x.title || '',
        x.displayTitle || '',
        x.bucket || '',
        x.waitingReason || '',
        x.engine || '',
        x.conversationId || '',
        Boolean(x.engineCapabilities?.openInMain),
        x.activeTool || '',
        x.activeToolObj?.category || '',
        x.activeToolObj?.target || '',
        x.stepsProgress?.done || 0,
        x.stepsProgress?.total || 0,
        x.toolStepCount || 0,
        x.branch || '',
        x.worktreePath || '',
        x.pushedToCoordinatorAt || '',
        x.notifiedCoordinatorAt || '',
        x.git?.aheadCount || 0,
        x.git?.dirtyCount || 0,
        Boolean(x.git?.merged),
        x.git?.mergeMethod || '',
        Boolean(x.codex?.abnormalExit),
        x.codex?.lastError || '',
        Boolean(x.canceledAt),
        x.updatedAt || '',
        x.createdAt || '',
      ]),
    });
    const hasCardsCache = typeof lastThreadsCardsRenderKey !== 'undefined';
    const hasOverviewTopCache = typeof lastOverviewTopRenderKey !== 'undefined';
    const isThreadsSecCollapsed =
      typeof threadsSectionCollapsed !== 'undefined' && Boolean(threadsSectionCollapsed);
    const hasRenderedThreadsList =
      typeof threadsCardsRenderedExpanded !== 'undefined'
        ? Boolean(threadsCardsRenderedExpanded)
        : true;
    const topEl =
      cardsEl && typeof cardsEl.querySelector === 'function'
        ? cardsEl.querySelector('#o2-overview-top')
        : null;
    const secEl =
      cardsEl && typeof cardsEl.querySelector === 'function'
        ? cardsEl.querySelector('#o2-threads-section')
        : null;
    const listEl =
      secEl && typeof secEl.querySelector === 'function'
        ? secEl.querySelector('#o2-threads-list')
        : cardsEl && typeof cardsEl.querySelector === 'function'
          ? cardsEl.querySelector('#o2-threads-list')
          : null;
    if (activeBoardTab === 'threads') {
      if (
        active.length > 0 &&
        topEl &&
        secEl &&
        listEl &&
        hasCardsCache &&
        lastThreadsCardsRenderKey
      ) {
        if (!hasOverviewTopCache || lastOverviewTopRenderKey !== nextOverviewTopKey || !topEl.innerHTML) {
          if (hasOverviewTopCache) lastOverviewTopRenderKey = nextOverviewTopKey;
          topEl.innerHTML = [
            renderRunningCard(working),
            renderTasksCard(waiting, idle, working.length, active.length),
          ].join('');
        }
        if (isThreadsSecCollapsed) {
          if (lastThreadsCardsRenderKey !== nextCardsKey) {
            if (typeof threadsCardsDirty !== 'undefined') threadsCardsDirty = true;
            if (typeof syncO2ThreadsHeaderInPlace === 'function') {
              syncO2ThreadsHeaderInPlace(cardsEl, active, decisionThreadIds, snap);
            }
          }
        } else {
          const shouldUpdateThreadsList =
            lastThreadsCardsRenderKey !== nextCardsKey ||
            !hasRenderedThreadsList ||
            (typeof threadsCardsDirty !== 'undefined' && Boolean(threadsCardsDirty));
          if (shouldUpdateThreadsList) {
            lastThreadsCardsRenderKey = nextCardsKey;
            if (typeof threadsCardsDirty !== 'undefined') threadsCardsDirty = false;
            if (typeof threadsCardsRenderedExpanded !== 'undefined') {
              threadsCardsRenderedExpanded = true;
            }
            if (typeof syncO2ThreadsHeaderInPlace === 'function') {
              syncO2ThreadsHeaderInPlace(cardsEl, active, decisionThreadIds, snap);
            }
            secEl.classList?.toggle?.('collapsed', false);
            listEl.hidden = false;
            listEl.innerHTML = renderO2ThreadsSection(
              waiting,
              working,
              idle,
              active,
              decisionThreadIds,
              { snap, cardsOnly: true },
            );
          }
        }
      } else {
        const shouldRenderCards =
          !hasCardsCache ||
          lastThreadsCardsRenderKey !== nextCardsKey ||
          !cardsEl.innerHTML ||
          (!isThreadsSecCollapsed && !hasRenderedThreadsList) ||
          (!isThreadsSecCollapsed &&
            typeof threadsCardsDirty !== 'undefined' &&
            Boolean(threadsCardsDirty));
        if (shouldRenderCards) {
          if (hasCardsCache) lastThreadsCardsRenderKey = nextCardsKey;
          if (hasOverviewTopCache) lastOverviewTopRenderKey = nextOverviewTopKey;
          if (typeof threadsCardsDirty !== 'undefined') threadsCardsDirty = false;
          if (typeof threadsCardsRenderedExpanded !== 'undefined') {
            threadsCardsRenderedExpanded = !isThreadsSecCollapsed && active.length > 0;
          }
          if (!active.length) {
            cardsEl.innerHTML = `
              <div class="empty">
                <div class="empty-title">${esc(t.emptyThreadsTitle)}</div>
                <p class="empty-body">${esc(t.emptyThreadsBody)}</p>
              </div>
            `;
          } else {
            cardsEl.innerHTML = [
              `<div id="o2-overview-top" class="o2-overview-top">${renderRunningCard(working)}${renderTasksCard(waiting, idle, working.length, active.length)}</div>`,
              renderO2ThreadsSection(waiting, working, idle, active, decisionThreadIds, { snap }),
            ].join('');
            bindOverviewEvents(cardsEl);
          }
        }
      }
    } else if (typeof threadsCardsDirty !== 'undefined' && nextCardsKey !== lastThreadsCardsRenderKey) {
      threadsCardsDirty = true;
    }

    // 2. Archived Pane: only rebuild DOM when the Archived tab is active (never rebuild on 30s ticks!)
    if (activeBoardTab === 'archived' && typeof renderArchivedPane === 'function') {
      renderArchivedPane(archived, archivedCount, snap);
    }

    // 3. Library Active Git Worktree Cards
    const wtCountEl = document.getElementById('wt-count');
    if (wtCountEl) wtCountEl.textContent = wtThreads.length > 0 ? String(wtThreads.length) : '';

    const nextLibWtKey = JSON.stringify({
      locale: curLocale,
      scopeKey: snapScopeKey,
      wt: wtThreads.map((x) => [
        x.threadId,
        x.title,
        x.worktreePath,
        x.branch,
        x.git?.aheadCount || 0,
        x.git?.dirtyCount || 0,
        Boolean(x.git?.merged),
        x.git?.mergeMethod || '',
        x.git?.lastCommit || '',
      ]),
    });
    const hasLibWtCache = typeof lastLibWtRenderKey !== 'undefined';
    const shouldRenderLibWt = hasLibWtCache
      ? (activeBoardTab === 'library' || !lastLibWtRenderKey) && nextLibWtKey !== lastLibWtRenderKey
      : true;
    const wtEl = document.getElementById('lib-wt-list');
    if (wtEl && shouldRenderLibWt) {
      if (hasLibWtCache) lastLibWtRenderKey = nextLibWtKey;
      if (!wtThreads.length) {
        wtEl.innerHTML = `<div class="empty">${esc(t.emptyWt)}</div>`;
      } else {
        wtEl.innerHTML = `<div class="wt-grid">${wtThreads.map(renderWorktreeCard).join('')}</div>`;
        bindOverviewEvents(wtEl);
      }
    }
    if (typeof memorySnapshot !== 'undefined' && memorySnapshot && typeof renderMemoryTopicsList === 'function') {
      renderMemoryTopicsList();
    }
    if (typeof renderExternalCodexSection === 'function') {
      renderExternalCodexSection(snap);
    }
    if (typeof syncLiveDurationTimer === 'function') {
      syncLiveDurationTimer(snap);
    }
  }

  // ---------- 1:1 Native Main Chat Matched Inline Thread Screen ----------
  function renderSkeletonLoader() {
    return `
      <div class="skel-wrap" aria-busy="true">
        <div class="shimmer-skeleton skel-card"></div>
        <div class="shimmer-skeleton skel-bubble"></div>
        <div class="shimmer-skeleton skel-line w-80"></div>
        <div class="shimmer-skeleton skel-line w-65"></div>
        <div class="shimmer-skeleton skel-line w-45"></div>
      </div>
    `;
  }

  function abortOpenThreadRequest() {
    openThreadReqSeq += 1;
    if (openThreadAbortController) {
      try {
        openThreadAbortController.abort();
      } catch {
        // Ignore abort errors
      }
      openThreadAbortController = null;
    }
    threadRefreshInFlight = false;
  }

  function renderThreadLoadError(errMessage = '') {
    const t = L();
    const detail = String(errMessage || '').trim() || t.threadLoadErrFallback;
    elChatStream.innerHTML = `
      <div class="thread-load-err" role="alert">
        <div class="thread-load-err-title">${esc(t.threadLoadErrTitle)}</div>
        <div class="thread-load-err-msg">${esc(detail)}</div>
        <button type="button" class="btn-retry-thread" data-action="retry-thread-load">${esc(t.threadLoadRetryBtn)}</button>
      </div>
    `;
    const retryBtn =
      typeof elChatStream.querySelector === 'function'
        ? elChatStream.querySelector('button[data-action="retry-thread-load"]')
        : null;
    if (retryBtn) {
      retryBtn.addEventListener('click', () => {
        if (typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId) {
          lastThreadStamp = '';
          lastRenderedItems = null;
          elChatStream.innerHTML = renderSkeletonLoader();
          if (typeof refreshOpenExternalCodexSession === 'function') {
            refreshOpenExternalCodexSession();
          }
          return;
        }
        if (!openThreadId) return;
        openThreadEpochRetryCount = 0;
        lastThreadStamp = '';
        lastRenderedItems = null;
        elChatStream.innerHTML = renderSkeletonLoader();
        refreshOpenThread(true, true);
      });
    }
  }

  function renderTraceToolInnerHtml(e) {
    const t = L();
    const cat = e.category || 'other';
    const raw = normalizeActivityText(e.rawTarget || e.target || e.label || '');

    if (cat === 'read') {
      const verb = e.running ? t.traceVerb.analyzing : t.traceVerb.analyzed;
      if (e.fileUri && e.shortFile) {
        const pill = renderFilePillHtml(e.shortFile, e.fileUri);
        const range = e.lineRange ? ` <span class="trace-dur">${esc(e.lineRange)}</span>` : '';
        return `${esc(verb)} ${pill}${range}`;
      }
      return `${esc(verb)} ${esc(raw)}`;
    }

    if (cat === 'edit') {
      const verb = e.running ? t.traceVerb.editing : t.traceVerb.edited;
      if (Array.isArray(e.files) && e.files.length > 0) {
        const pills = e.files
          .map((f) => {
            const label = f?.shortName || f?.path || 'file';
            if (f?.fileUri) {
              return renderFilePillHtml(label, f.fileUri);
            }
            const titleAttr = f?.path ? ` title="${esc(f.path)}"` : '';
            return `<span class="file-pill pt-file-chip"${titleAttr}>${esc(label)}</span>`;
          })
          .join('');
        const moreText =
          Number(e.moreFilesCount) > 0
            ? ` <span class="trace-dur">${esc(typeof t.traceMoreFiles === 'function' ? t.traceMoreFiles(e.moreFilesCount) : `+${e.moreFilesCount} more`)}</span>`
            : '';
        return `${esc(verb)} <span class="pt-file-pills">${pills}</span>${moreText}`;
      }
      if (e.fileUri && e.shortFile) {
        const pill = renderFilePillHtml(e.shortFile, e.fileUri);
        return `${esc(verb)} ${pill}`;
      }
      return `${esc(verb)} ${esc(raw)}`;
    }

    if (cat === 'cmd') {
      const verb = e.running ? t.traceVerb.runningCmd : t.traceVerb.ranCmd;
      const exitCode =
        e.exitCode !== undefined && e.exitCode !== null && Number.isFinite(Number(e.exitCode))
          ? Number(e.exitCode)
          : null;
      const exitBadge =
        exitCode !== null && exitCode !== 0
          ? ` <span class="pt-exit-badge">${esc(typeof t.traceExitCode === 'function' ? t.traceExitCode(exitCode) : `exit ${exitCode}`)}</span>`
          : '';
      return `${esc(verb)} ${esc(lowerFirst(raw))}${exitBadge}`;
    }

    if (cat === 'search') {
      const verb = e.running ? t.traceVerb.searching : t.traceVerb.searched;
      return `${esc(verb)} ${esc(raw)}`;
    }

    if (cat === 'mcp') {
      const verb = e.running ? t.traceVerb.calling : t.traceVerb.called;
      return `${esc(verb)} ${esc(raw)}`;
    }

    const verb = e.running ? t.traceVerb.using : t.traceVerb.used;
    return `${esc(verb)} ${esc(raw)}`;
  }

  function renderTraceDiffHtml(diffText) {
    const raw = String(diffText || '').trim();
    if (!raw) return '';
    const lines = raw.split(/\r?\n/);
    const body = lines
      .map((line) => {
        let cls = 'diff-ctx';
        if (line.startsWith('@@') || line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('diff --git')) {
          cls = 'diff-hunk';
        } else if (line.startsWith('+')) {
          cls = 'diff-add';
        } else if (line.startsWith('-')) {
          cls = 'diff-del';
        }
        return `<div class="pt-diff-line ${cls}">${esc(line)}</div>`;
      })
      .join('');
    return `<div class="pt-trace-diff">${body}</div>`;
  }

  function renderTraceEntriesHtml(it) {
    const t = L();
    const entries =
      Array.isArray(it.entries) && it.entries.length > 0
        ? it.entries
        : [
            ...(it.thinking ? [{ kind: 'thought', durationSec: 1, text: it.thinking }] : []),
            ...(Array.isArray(it.calls) ? it.calls.map((c) => ({ ...c, kind: 'tool' })) : []),
          ];

    return entries
      .map((e, eIdx) => {
        if (e.kind === 'thought') {
          const detId = `${it.id}-th-${eIdx}`;
          const subOpen = openSubDetailIds.has(detId) ? ' open' : '';
          return `
            <details class="trace-thought" data-det-id="${esc(detId)}"${subOpen}>
              <summary>
                <span>${esc(t.thoughtFor(fmtWorkedDuration(e.durationSec || 1)))}</span>
                <span class="trace-chev">${ICONS.chevronRight}</span>
              </summary>
              <div class="trace-think">${esc(e.text || '')}</div>
            </details>
          `;
        }

        if (e.kind === 'note') {
          return `<div class="trace-think">${renderInlineMd(e.text || '')}</div>`;
        }

        const innerHtml = renderTraceToolInnerHtml(e);
        const hasDiff = Boolean(e.diffPreview);
        const hasCmdDetail =
          e.category === 'cmd' &&
          Boolean(e.detail) &&
          (String(e.detail).trim() !== String(e.rawTarget || e.target || '').trim() ||
            String(e.detail).includes('\n') ||
            String(e.detail).length > 72);
        if (e.outputPreview || hasDiff || hasCmdDetail) {
          const detId = `${it.id}-tl-${eIdx}`;
          const subOpen = openSubDetailIds.has(detId) ? ' open' : '';
          const cmdHtml = hasCmdDetail
            ? `<div class="pt-trace-cmd">$ ${esc(e.detail)}</div>`
            : '';
          const bodyHtml = hasDiff
            ? renderTraceDiffHtml(e.diffPreview)
            : e.outputPreview
              ? `<pre>${esc(e.outputPreview)}</pre>`
              : '';
          return `
            <details class="trace-step" data-det-id="${esc(detId)}"${subOpen}>
              <summary>
                <span>${innerHtml}</span>
                <span class="trace-chev">${ICONS.chevronRight}</span>
              </summary>
              ${cmdHtml}${bodyHtml}
            </details>
          `;
        }
        return `<div class="trace-step"><div class="trace-step-line"><span>${innerHtml}</span></div></div>`;
      })
      .join('');
  }

  function getCurrentEffectiveSettings() {
    if (loadedSettingsData?.effective) return loadedSettingsData.effective;
    const scopeKey = loadedSettingsData?.scopeKey || activeScopeKey || '';
    return {
      scopeKey,
      scopeKind: scopeKey ? 'workspace' : 'unscoped',
      projectName: '',
      scopeLabel: '',
      hasProjectOverride: false,
      coordinatorId: '',
      coordinatorModel: '',
      coordinatorModelDisplayName: '',
      worktreeModel: 'inherit',
      readOnlyModel: 'inherit',
      reviewModel: 'inherit',
      worktreeModelLabel: L().settingsInheritOption,
      readOnlyModelLabel: L().settingsInheritOption,
      reviewModelLabel: L().settingsInheritOption,
      worktreeSource: 'global',
      readOnlySource: 'global',
      reviewSource: 'global',
      global: {
        worktreeModel: 'inherit',
        readOnlyModel: 'inherit',
        reviewModel: 'inherit',
        worktreeModelLabel: L().settingsInheritOption,
        readOnlyModelLabel: L().settingsInheritOption,
        reviewModelLabel: L().settingsInheritOption,
      },
      project: {
        worktreeModel: '',
        readOnlyModel: '',
        reviewModel: '',
        worktreeModelLabel: '',
        readOnlyModelLabel: '',
        reviewModelLabel: '',
      },
    };
  }

  function getCoordinatorModelDisplayName() {
    return sanitizeModelDisplayText(
      loadedSettingsData?.coordinatorModelDisplayName ||
        loadedSettingsData?.effective?.coordinatorModelDisplayName ||
        '',
    );
  }

  function hasBoundCoordinatorSession() {
    return Boolean(
      lastSnap?.coordinator?.conversationId ||
        loadedSettingsData?.effective?.coordinatorId,
    );
  }

  function isSelectElementFocused(el) {
    return Boolean(el && typeof document !== 'undefined' && document.activeElement === el);
  }

  function getSettingsInheritOptionLabel() {
    const t = L();
    const coordName = getCoordinatorModelDisplayName();
    if (coordName) return t.settingsInheritWithModel(coordName);
    if (hasBoundCoordinatorSession()) return t.settingsInheritDraftOption;
    return t.settingsInheritOption;
  }

  function resolveSettingsOptionValue(rawVal) {
    const val = String(rawVal || '').trim();
    if (!val) return '';
    const low = val.toLowerCase();
    if (low === 'inherit') return 'inherit';
    if (low === 'pro' || low === 'flash' || low === 'flash_lite') return low;
    if (low === 'flash-lite' || low === 'lite') return 'flash_lite';
    if (low === 'default' || low === 'auto') return '';
    const matched = getModelByIdFromCatalog(val);
    if (matched) return matched.id || matched.modelId || matched.modelEnum || val;
    return val;
  }

  function resolveSettingsModelDisplay(rawVal, { compactInherit = false } = {}) {
    const val = String(rawVal || '').trim();
    if (!val || val.toLowerCase() === 'inherit') {
      const t = L();
      const coordName = sanitizeModelDisplayText(getCoordinatorModelDisplayName());
      if (compactInherit) {
        return coordName ? `${t.settingsInheritShort}: ${coordName}` : t.settingsInheritShort;
      }
      return getSettingsInheritOptionLabel();
    }
    const matched = getModelByIdFromCatalog(val);
    if (matched?.label) return sanitizeModelDisplayText(matched.label);
    const savedLabels = loadedSettingsData?.settings?.labels;
    if (savedLabels && savedLabels[val]) return sanitizeModelDisplayText(savedLabels[val]);
    return formatModelDisplay(val);
  }

  function getDispatchThreadMode() {
    if (dispatchThreadMode === 'worktree' && lastHasGitRepo === false) return 'readonly';
    if (dispatchThreadMode === 'readonly' || dispatchThreadMode === 'review') {
      return dispatchThreadMode;
    }
    return 'worktree';
  }

  function normalizeSettingsModeKind(kind) {
    const low = String(kind || '').trim().toLowerCase();
    if (low === 'review') return 'review';
    if (low === 'readonly' || low === 'read_only') return 'readOnly';
    return 'worktree';
  }

  function settingsModeToCodexKey(kind) {
    const k = normalizeSettingsModeKind(kind);
    return k === 'readOnly' ? 'readonly' : k;
  }

  function resolveEffectiveCodexModePair(codexCfg = {}, mode = 'worktree') {
    const mKey = settingsModeToCodexKey(mode);
    const modeEntry = codexCfg?.modeModels?.[mKey];
    const modeModel = String(modeEntry?.model || '').trim();
    const modeEffort = String(modeEntry?.reasoningEffort || '').trim().toLowerCase();
    if (modeModel) {
      return { model: modeModel, reasoningEffort: modeEffort };
    }
    const legacyModel = String(codexCfg?.defaultModel || '').trim();
    const legacyEffort = String(codexCfg?.defaultReasoningEffort || '').trim().toLowerCase();
    return {
      model: legacyModel,
      reasoningEffort: modeEffort || legacyEffort,
    };
  }

  function formatCodexEffortDisplay(effort) {
    const map = {
      minimal: 'Minimal',
      low: 'Low',
      medium: 'Medium',
      high: 'High',
      xhigh: 'XHigh',
      max: 'Max',
      ultra: 'Ultra',
    };
    const key = String(effort || '').trim().toLowerCase();
    return map[key] || key || '';
  }

  function getCodexCatalogModelsList() {
    const probe = typeof lastCodexProbe !== 'undefined' ? lastCodexProbe : null;
    if (Array.isArray(probe?.models) && probe.models.length > 0) {
      return probe.models;
    }
    const cfgModel = String(probe?.config?.model || '').trim();
    if (cfgModel) {
      const levels =
        Array.isArray(probe?.config?.enabledReasoningEfforts) &&
        probe.config.enabledReasoningEfforts.length > 0
          ? probe.config.enabledReasoningEfforts
          : ['low', 'medium', 'high', 'xhigh'];
      return [
        {
          slug: cfgModel,
          displayName: formatModelDisplay(cfgModel),
          defaultReasoningLevel: String(probe?.config?.model_reasoning_effort || '').trim(),
          supportedReasoningLevels: levels.map((e) => ({ effort: e })),
        },
      ];
    }
    return [];
  }

  function formatCodexModelWithEffortLabel(slug = '', effort = '') {
    const cleanSlug = String(slug || '').trim();
    if (!cleanSlug) return '';
    const models = getCodexCatalogModelsList();
    const hit = models.find((item) => item && item.slug === cleanSlug) || null;
    const baseName = sanitizeModelDisplayText(
      hit?.displayName || formatModelDisplay(cleanSlug) || cleanSlug,
    );
    const effStr = formatCodexEffortDisplay(effort);
    return effStr ? `${baseName} (${effStr})` : baseName;
  }

  function formatCodexAutoDisplayForMode(effCodex = {}, mode = 'worktree') {
    const t = L();
    const pair = resolveEffectiveCodexModePair(effCodex, mode);
    const probe = typeof lastCodexProbe !== 'undefined' ? lastCodexProbe : null;
    if (pair.model) {
      return formatCodexModelWithEffortLabel(pair.model, pair.reasoningEffort);
    }
    const cfgModel = String(probe?.config?.model || '').trim();
    const cfgEffort = String(probe?.config?.model_reasoning_effort || '').trim();
    if (cfgModel) {
      return t.codexDefaultModelAuto(
        formatCodexModelWithEffortLabel(cfgModel, pair.reasoningEffort || cfgEffort),
      );
    }
    const baseAuto = t.codexConfigTomlLabel || t.codexDefaultModelAuto('');
    const effStr = formatCodexEffortDisplay(pair.reasoningEffort);
    return effStr ? `${baseAuto} (${effStr})` : baseAuto;
  }

  function getEffectiveDefaultDisplayForMode(mode, explicitEngine = '') {
    const t = L();
    const eff = getCurrentEffectiveSettings();
    const m = mode === 'review' ? 'review' : mode === 'readonly' ? 'readonly' : 'worktree';
    const activeEngine =
      explicitEngine === 'codex' || explicitEngine === 'antigravity'
        ? explicitEngine
        : getDispatchEngine();
    if (activeEngine === 'codex') {
      const codexLabel = formatCodexAutoDisplayForMode(eff?.codex || {}, m);
      return `${t.fEngineCodex}: ${codexLabel}`;
    }
    const effModelId =
      (m === 'review'
        ? eff.reviewModel
        : m === 'readonly'
          ? eff.readOnlyModel
          : eff.worktreeModel) || 'inherit';
    if (String(effModelId).toLowerCase() === 'inherit') {
      return resolveSettingsModelDisplay('inherit', { compactInherit: true });
    }
    const presetLabel =
      m === 'review'
        ? eff.reviewModelLabel
        : m === 'readonly'
          ? eff.readOnlyModelLabel
          : eff.worktreeModelLabel;
    return presetLabel || resolveSettingsModelDisplay(effModelId) || t.settingsInheritShort;
  }

  function getEffectiveDefaultEngineForMode(mode = getDispatchThreadMode()) {
    const eff = getCurrentEffectiveSettings();
    const engMap = eff?.codex?.defaultEngines;
    if (!engMap || typeof engMap !== 'object') return 'antigravity';
    const raw =
      mode === 'review' ? engMap.review : mode === 'readonly' ? engMap.readonly : engMap.worktree;
    return raw === 'codex' ? 'codex' : 'antigravity';
  }

  function getDispatchEngine() {
    if (
      typeof dispatchEngineOverride !== 'undefined' &&
      (dispatchEngineOverride === 'codex' || dispatchEngineOverride === 'antigravity')
    ) {
      return dispatchEngineOverride;
    }
    if (typeof getEffectiveDefaultEngineForMode === 'function') {
      return getEffectiveDefaultEngineForMode(getDispatchThreadMode());
    }
    return 'antigravity';
  }

  function syncDispatchCodexBanner() {
    if (typeof elFCodexBanner === 'undefined' || !elFCodexBanner) return;
    const t = L();
    const engine = getDispatchEngine();
    const bannerTextEl = typeof elFCodexBannerText !== 'undefined' ? elFCodexBannerText : null;
    const installBtnEl = typeof elBtnFCodexInstall !== 'undefined' ? elBtnFCodexInstall : null;
    const copyLoginBtnEl = typeof elBtnFCodexCopyLogin !== 'undefined' ? elBtnFCodexCopyLogin : null;
    const settingsBtnEl = typeof elBtnFCodexSettings !== 'undefined' ? elBtnFCodexSettings : null;
    if (engine !== 'codex') {
      elFCodexBanner.hidden = true;
      return;
    }
    if (typeof supportsCodexEngine !== 'function' || !supportsCodexEngine()) {
      elFCodexBanner.hidden = false;
      if (bannerTextEl) bannerTextEl.textContent = t.codexUnsupportedHint;
      if (installBtnEl) installBtnEl.hidden = true;
      if (copyLoginBtnEl) copyLoginBtnEl.hidden = true;
      if (settingsBtnEl) settingsBtnEl.hidden = true;
      return;
    }
    const probeObj = typeof lastCodexProbe !== 'undefined' ? lastCodexProbe : null;
    if (!probeObj) {
      elFCodexBanner.hidden = true;
      const loading = typeof codexProbeLoading !== 'undefined' && codexProbeLoading;
      if (typeof loadCodexProbe === 'function' && !loading) {
        loadCodexProbe(false);
      }
      return;
    }
    if (!probeObj.installed) {
      elFCodexBanner.hidden = false;
      if (bannerTextEl) bannerTextEl.textContent = t.codexDrawerMissingWarn;
      if (installBtnEl) {
        installBtnEl.hidden = false;
        installBtnEl.textContent = t.codexInstallBtn;
      }
      if (copyLoginBtnEl) copyLoginBtnEl.hidden = true;
      if (settingsBtnEl) {
        settingsBtnEl.hidden = false;
        settingsBtnEl.textContent = t.codexSettingsBtn;
      }
      return;
    }
    if (!probeObj.loginStatus?.loggedIn) {
      elFCodexBanner.hidden = false;
      if (bannerTextEl) bannerTextEl.textContent = t.codexDrawerUnauthWarn;
      if (installBtnEl) installBtnEl.hidden = true;
      if (copyLoginBtnEl) {
        copyLoginBtnEl.hidden = false;
        copyLoginBtnEl.textContent = t.codexCopyLoginBtn;
      }
      if (settingsBtnEl) {
        settingsBtnEl.hidden = false;
        settingsBtnEl.textContent = t.codexSettingsBtn;
      }
      return;
    }
    elFCodexBanner.hidden = true;
  }

  function syncDispatchModeUi() {
    const t = L();
    const mode = getDispatchThreadMode();
    const engine = getDispatchEngine();
    const hasGit = lastHasGitRepo !== false;
    const modeButtons = [
      [elBtnModeWorktree, 'worktree', t.fModeWorktree],
      [elBtnModeReadOnly, 'readonly', t.fModeReadOnly],
      [elBtnModeReview, 'review', t.fModeReview],
    ];
    for (const [btn, key, label] of modeButtons) {
      if (!btn) continue;
      btn.textContent = label;
      const active = mode === key;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    const agyBtnEl = typeof elBtnEngineAgy !== 'undefined' ? elBtnEngineAgy : null;
    const codexBtnEl = typeof elBtnEngineCodex !== 'undefined' ? elBtnEngineCodex : null;
    for (const [btn, engKey, engLabel] of [
      [agyBtnEl, 'antigravity', t.fEngineAgy],
      [codexBtnEl, 'codex', t.fEngineCodex],
    ]) {
      if (!btn) continue;
      btn.textContent = engLabel;
      const active = engine === engKey;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    if (elBtnModeWorktree) {
      elBtnModeWorktree.disabled = !hasGit;
      elBtnModeWorktree.title = hasGit ? '' : t.fWtDisabled;
    }
    const showBranch = mode === 'worktree' && hasGit;
    if (elFBranchField) elFBranchField.hidden = !showBranch;
    const branchIn = document.getElementById('f-branch');
    if (branchIn) branchIn.disabled = !showBranch;
    if (elLblFModeHint) {
      const effLabel = getEffectiveDefaultDisplayForMode(mode, engine);
      if (mode === 'review') {
        elLblFModeHint.textContent = t.fModeHintReview(effLabel);
      } else if (!hasGit) {
        elLblFModeHint.textContent = `${t.fModeHintNoGit} ${t.fModeHintReadOnly(effLabel)}`;
      } else if (mode === 'readonly') {
        elLblFModeHint.textContent = t.fModeHintReadOnly(effLabel);
      } else {
        elLblFModeHint.textContent = t.fModeHintWorktree(effLabel);
      }
    }
    syncDispatchCodexBanner();
  }

  function getSupportedCodexEffortsForSlug(slug = '', fallbackSlug = '', desiredEffort = '') {
    const models = getCodexCatalogModelsList();
    const effectiveSlug = String(slug || '').trim() || String(fallbackSlug || '').trim();
    const hit = effectiveSlug ? models.find((m) => m && m.slug === effectiveSlug) || null : null;
    const rawLevels =
      Array.isArray(hit?.supportedReasoningLevels) && hit.supportedReasoningLevels.length > 0
        ? hit.supportedReasoningLevels
            .map((r) => String(r?.effort || r || '').trim().toLowerCase())
            .filter(Boolean)
        : ['low', 'medium', 'high', 'xhigh'];
    const levels = [];
    for (const lv of rawLevels) {
      if (lv && !levels.includes(lv)) levels.push(lv);
    }
    const cleanDesired = String(desiredEffort || '').trim().toLowerCase();
    if (
      cleanDesired &&
      ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(cleanDesired) &&
      !levels.includes(cleanDesired)
    ) {
      levels.push(cleanDesired);
    }
    return levels;
  }

  function syncDispatchCodexEffortSelect(selectedSlug = '', desiredEffort = '') {
    if (!elFTier) return;
    const t = L();
    const effCodex = getCurrentEffectiveSettings()?.codex || {};
    const modePair = resolveEffectiveCodexModePair(effCodex, getDispatchThreadMode());
    const isFollowSetting = !selectedSlug || selectedSlug === '__follow_global__';
    const effectiveSlug = !isFollowSetting
      ? selectedSlug
      : modePair.model || lastCodexProbe?.config?.model || '';
    const displayEffort = isFollowSetting ? modePair.reasoningEffort : desiredEffort;
    const levels = getSupportedCodexEffortsForSlug(effectiveSlug, '', displayEffort);
    const opts = [
      `<option value="">${esc(t.codexEffortFollowConfig)}</option>`,
      ...levels.map(
        (lv) => `<option value="${esc(lv)}">${esc(formatCodexEffortDisplay(lv) || lv)}</option>`,
      ),
    ];
    elFTier.innerHTML = opts.join('');
    elFTier.disabled = isFollowSetting;
    elFTier.value = displayEffort && levels.includes(displayEffort) ? displayEffort : '';
  }

  function setDispatchThreadMode(nextMode) {
    const hasGit = lastHasGitRepo !== false;
    let target = nextMode === 'review' || nextMode === 'readonly' ? nextMode : 'worktree';
    if (target === 'worktree' && !hasGit) target = 'readonly';
    dispatchThreadMode = target;
    populateDispatchModelSelect();
  }

  function setDispatchEngine(nextEngine) {
    dispatchEngineOverride = nextEngine === 'codex' ? 'codex' : 'antigravity';
    populateDispatchModelSelect();
    if (dispatchEngineOverride === 'codex' && typeof loadCodexProbe === 'function') {
      loadCodexProbe(false);
    }
  }

  function readDispatchModelValue() {
    if (!elFModel) return '';
    if (elFModel.value === '__follow_global__') return '';
    if (getDispatchEngine() === 'codex') {
      return String(elFModel.value || '').trim();
    }
    if (elFModel.value === '__inherit__' || elFModel.value === 'inherit') return 'inherit';
    if (elFTier && elFTier.options.length > 0) return elFTier.value;
    const grp = dispatchModelGroups.find((g) => g.key === elFModel.value) || null;
    if (grp?.defaultValue !== undefined) return grp.defaultValue;
    return resolveSettingsOptionValue(elFModel.value);
  }

  function readDispatchReasoningEffortValue() {
    if (getDispatchEngine() !== 'codex' || !elFTier || elFTier.disabled) return '';
    return String(elFTier.value || '').trim();
  }

  function resetDispatchModelSelect() {
    if (!elFModel) return;
    if ([...elFModel.options].some((o) => o.value === '__follow_global__')) {
      elFModel.value = '__follow_global__';
    } else if (elFModel.options[0]) {
      elFModel.selectedIndex = 0;
    }
    if (getDispatchEngine() === 'codex') {
      syncDispatchCodexEffortSelect(elFModel.value || '__follow_global__', '');
      return;
    }
    const grp = dispatchModelGroups.find((g) => g.key === elFModel.value) || null;
    if (elFTier) {
      if (grp) {
        populateSettingsTierSelect(elFTier, grp, grp.defaultValue ?? '');
      } else {
        elFTier.innerHTML = `<option value="">${esc(L().settingsTierNone)}</option>`;
        elFTier.value = '';
        elFTier.disabled = true;
      }
    }
  }

  function isDispatchDrawerOpen() {
    return Boolean(typeof elDrawer !== 'undefined' && elDrawer && elDrawer.classList?.contains?.('open'));
  }

  function syncDispatchModelSelectForState({ onlyIfChanged = true } = {}) {
    if (isDispatchDrawerOpen()) {
      populateDispatchModelSelect({ onlyIfChanged });
    } else {
      if (typeof dispatchModelSelectDirty !== 'undefined') {
        dispatchModelSelectDirty = true;
      }
      if (typeof syncDispatchModeUi === 'function') {
        syncDispatchModeUi();
      }
    }
  }

  function populateDispatchModelSelect(opts = {}) {
    if (!elFModel) {
      syncDispatchModeUi();
      return;
    }
    const t = L();
    const curEngine = getDispatchEngine();
    const sameEngine = (populateDispatchModelSelect._lastEngine || '') === curEngine;
    populateDispatchModelSelect._lastEngine = curEngine;
    const mode = getDispatchThreadMode();

    const wantOnlyIfChanged = Boolean(opts && opts.onlyIfChanged);
    let nextDispatchKey = '';
    if (typeof lastDispatchModelSelectKey !== 'undefined') {
      const prevSelModel =
        curEngine === 'codex'
          ? sameEngine && elFModel.options?.length && elFModel.value !== '__follow_global__'
            ? elFModel.value
            : '__follow_global__'
          : sameEngine && elFModel.options?.length
            ? readDispatchModelValue()
            : '';
      const prevSelEffort =
        curEngine === 'codex' && sameEngine && elFTier && !elFTier.disabled ? elFTier.value : '';
      nextDispatchKey = JSON.stringify({
        locale: typeof curLocale !== 'undefined' ? curLocale : 'en',
        hasGit: typeof lastHasGitRepo !== 'undefined' ? lastHasGitRepo !== false : true,
        engine: curEngine,
        mode,
        prevSelModel,
        prevSelEffort,
        codexEff: curEngine === 'codex' ? getCurrentEffectiveSettings()?.codex || null : null,
        codexModels:
          curEngine === 'codex' && typeof getCodexCatalogModelsList === 'function'
            ? getCodexCatalogModelsList().map((m) => `${m.slug}:${m.displayName || ''}`)
            : null,
        effLabel:
          curEngine !== 'codex' ? getEffectiveDefaultDisplayForMode(mode, 'antigravity') : '',
        inheritLabel: curEngine !== 'codex' ? getSettingsInheritOptionLabel() : '',
        modelsSig:
          curEngine !== 'codex' &&
          typeof selectableModels !== 'undefined' &&
          Array.isArray(selectableModels)
            ? selectableModels.map(
                (m) =>
                  `${m?.modelOrAlias?.model || m?.model || m?.id || ''}:${m?.label || ''}:${m?.tagTitle || ''}`,
              )
            : [],
      });
      if (
        wantOnlyIfChanged &&
        typeof dispatchModelSelectDirty !== 'undefined' &&
        !dispatchModelSelectDirty &&
        lastDispatchModelSelectKey === nextDispatchKey &&
        elFModel.options?.length > 0
      ) {
        syncDispatchModeUi();
        return;
      }
    }

    if (curEngine === 'codex') {
      const prevSlug =
        sameEngine && elFModel.options.length && elFModel.value !== '__follow_global__'
          ? elFModel.value
          : '__follow_global__';
      const prevEffort = sameEngine && elFTier && !elFTier.disabled ? elFTier.value : '';
      const effCodex = getCurrentEffectiveSettings()?.codex || {};
      const models = getCodexCatalogModelsList();
      const autoLabel = formatCodexAutoDisplayForMode(effCodex, mode);
      const followText = t.useSettingsDefault
        ? t.useSettingsDefault(autoLabel)
        : t.codexDefaultModelAuto(autoLabel);
      const optHtml = [
        `<option value="__follow_global__">${esc(followText)}</option>`,
        ...models.map(
          (m) =>
            `<option value="${esc(m.slug)}">${esc(sanitizeModelDisplayText(m.displayName || m.slug))}</option>`,
        ),
      ];
      elFModel.innerHTML = optHtml.join('');
      const hasPrev = [...elFModel.options].some((o) => o.value === prevSlug);
      elFModel.value = hasPrev ? prevSlug : '__follow_global__';
      dispatchModelGroups = [];
      syncDispatchCodexEffortSelect(elFModel.value, prevEffort);
      syncDispatchModeUi();
      if (typeof lastDispatchModelSelectKey !== 'undefined') {
        lastDispatchModelSelectKey = nextDispatchKey;
      }
      if (typeof dispatchModelSelectDirty !== 'undefined') {
        dispatchModelSelectDirty = false;
      }
      return;
    }
    const prevVal = sameEngine && elFModel.options.length ? readDispatchModelValue() : '';
    const effLabel = getEffectiveDefaultDisplayForMode(mode, 'antigravity');

    const inheritLabel = getSettingsInheritOptionLabel();
    const baseGroups = buildModelFamilyGroups(selectableModels, {
      includeFollowGlobal: true,
      followGlobalLabel: t.useSettingsDefault(effLabel || t.settingsInheritShort),
      followGlobalTierLabel: t.settingsTierNone,
      includeInherit: true,
      inheritLabel,
      inheritTierLabel: t.settingsTierNone,
      defaultTierLabel: t.settingsTierDefault,
      standardTierLabel: t.settingsTierStandard,
    });

    dispatchModelGroups = populateSettingsModelPair(
      elFModel,
      elFTier,
      baseGroups,
      prevVal,
      '',
    );
    syncDispatchModeUi();
    if (typeof lastDispatchModelSelectKey !== 'undefined') {
      lastDispatchModelSelectKey = nextDispatchKey;
    }
    if (typeof dispatchModelSelectDirty !== 'undefined') {
      dispatchModelSelectDirty = false;
    }
  }

  function buildSettingsSlotGroups(scope, followGlobalLabel = '') {
    const t = L();
    const inheritLabel = getSettingsInheritOptionLabel();
    return buildModelFamilyGroups(selectableModels, {
      includeFollowGlobal: scope === 'project',
      followGlobalLabel,
      followGlobalTierLabel: t.settingsTierNone,
      includeInherit: true,
      inheritLabel,
      inheritTierLabel: t.settingsTierNone,
      defaultTierLabel: t.settingsTierDefault,
      standardTierLabel: t.settingsTierStandard,
    });
  }

  function populateSettingsTierSelect(elTier, group, targetValue = '') {
    if (!elTier) return;
    const tiers = Array.isArray(group?.tiers) ? group.tiers : [];
    elTier.innerHTML = tiers
      .map((tier) => `<option value="${esc(tier.value)}">${esc(tier.label)}</option>`)
      .join('');
    const hasMatch = tiers.some((tier) => tier.value === targetValue);
    if (hasMatch) {
      elTier.value = targetValue;
    } else if (tiers.some((tier) => tier.value === group?.defaultValue)) {
      elTier.value = group.defaultValue;
    } else if (tiers[0]) {
      elTier.value = tiers[0].value;
    }
    elTier.disabled = !group || !group.hasTiers || tiers.length <= 1;
  }

  function populateSettingsModelPair(
    elModel,
    elTier,
    groups,
    targetValue = '',
    fallbackValue = settingsScope === 'project' ? '' : 'inherit',
  ) {
    if (!elModel) return groups;
    const t = L();
    const sel = resolveModelFamilySelection(targetValue, groups, {
      savedLabels: loadedSettingsData?.settings?.labels,
      defaultTierLabel: t.settingsTierDefault,
      fallbackValue,
    });
    const nextGroups = sel.groups;
    if (
      (isSelectElementFocused(elModel) || isSelectElementFocused(elTier)) &&
      elModel.options?.length > 0
    ) {
      return nextGroups;
    }
    elModel.innerHTML = nextGroups
      .map((g) => `<option value="${esc(g.key)}">${esc(g.label)}</option>`)
      .join('');
    elModel.value = sel.groupKey;
    populateSettingsTierSelect(elTier, sel.group, sel.value);
    return nextGroups;
  }

  let settingsRowDrafts = { global: {}, project: {} };

  const SETTINGS_ROW_META = {
    worktree: {
      kind: 'worktree',
      codexKey: 'worktree',
      prop: 'worktreeModel',
      labelProp: 'worktreeModelLabel',
      engineElId: 'set-worktree-engine',
      modelElId: 'set-worktree-model',
      tierElId: 'set-worktree-tier',
      descElId: 'desc-set-worktree',
      engineLabelElId: 'lbl-set-worktree-engine',
      modelLabelElId: 'lbl-set-worktree-model',
      tierLabelElId: 'lbl-set-worktree-tier',
    },
    readOnly: {
      kind: 'readOnly',
      codexKey: 'readonly',
      prop: 'readOnlyModel',
      labelProp: 'readOnlyModelLabel',
      engineElId: 'set-readonly-engine',
      modelElId: 'set-readonly-model',
      tierElId: 'set-readonly-tier',
      descElId: 'desc-set-readonly',
      engineLabelElId: 'lbl-set-readonly-engine',
      modelLabelElId: 'lbl-set-readonly-model',
      tierLabelElId: 'lbl-set-readonly-tier',
    },
    review: {
      kind: 'review',
      codexKey: 'review',
      prop: 'reviewModel',
      labelProp: 'reviewModelLabel',
      engineElId: 'set-review-engine',
      modelElId: 'set-review-model',
      tierElId: 'set-review-tier',
      descElId: 'desc-set-review',
      engineLabelElId: 'lbl-set-review-engine',
      modelLabelElId: 'lbl-set-review-model',
      tierLabelElId: 'lbl-set-review-tier',
    },
  };

  function getSettingsRowMeta(kind) {
    return SETTINGS_ROW_META[normalizeSettingsModeKind(kind)];
  }

  function getSettingsRowDom(kind) {
    const meta = getSettingsRowMeta(kind);
    const getById = (id) => (typeof document !== 'undefined' && id ? document.getElementById(id) : null);
    return {
      meta,
      elEngine: getById(meta.engineElId),
      elModel:
        getById(meta.modelElId) ||
        (meta.kind === 'worktree' ? elSetWorktree : meta.kind === 'review' ? elSetReview : elSetReadOnly),
      elTier:
        getById(meta.tierElId) ||
        (meta.kind === 'worktree'
          ? elSetWorktreeTier
          : meta.kind === 'review'
            ? elSetReviewTier
            : elSetReadOnlyTier),
      elDesc: getById(meta.descElId),
    };
  }

  function getSettingsRowDraft(scope = settingsScope, kind = 'worktree') {
    const sKey = scope === 'project' ? 'project' : 'global';
    const cKey = settingsModeToCodexKey(kind);
    if (!settingsRowDrafts[sKey]) settingsRowDrafts[sKey] = {};
    if (!settingsRowDrafts[sKey][cKey]) {
      settingsRowDrafts[sKey][cKey] = {
        engine: null,
        agyModel: null,
        codexModel: null,
        codexEffort: null,
        lastRenderedEngine: '',
      };
    }
    return settingsRowDrafts[sKey][cKey];
  }

  function resetSettingsRowDrafts(scope = '') {
    if (!scope || scope === 'global') settingsRowDrafts.global = {};
    if (!scope || scope === 'project') settingsRowDrafts.project = {};
  }

  function getGlobalCodexEngine(kind) {
    const eff = getCurrentEffectiveSettings();
    const cKey = settingsModeToCodexKey(kind);
    const raw = String(eff?.codex?.global?.defaultEngines?.[cKey] || 'antigravity').trim();
    return raw === 'codex' ? 'codex' : 'antigravity';
  }

  function getSavedCodexEngineForScope(kind, scope = settingsScope) {
    const eff = getCurrentEffectiveSettings();
    const cKey = settingsModeToCodexKey(kind);
    if (scope === 'project') {
      const rawProj = String(eff?.codex?.project?.defaultEngines?.[cKey] || '').trim();
      return rawProj === 'codex' || rawProj === 'antigravity' ? rawProj : '';
    }
    return getGlobalCodexEngine(kind);
  }

  function getSavedCodexModePair(kind, scope = settingsScope) {
    const eff = getCurrentEffectiveSettings();
    const codexEff = eff?.codex || {};
    const cKey = settingsModeToCodexKey(kind);
    if (scope === 'project') {
      const proj = codexEff.project || {};
      const entry = proj.modeModels?.[cKey];
      const model = String(entry?.model || '').trim();
      const effort = String(entry?.reasoningEffort || '').trim().toLowerCase();
      if (model) return { model, reasoningEffort: effort };
      return {
        model: String(proj.defaultModel || '').trim(),
        reasoningEffort: effort || String(proj.defaultReasoningEffort || '').trim().toLowerCase(),
      };
    }
    return resolveEffectiveCodexModePair(codexEff.global || codexEff, cKey);
  }

  function readSettingsEngineValue(kind, scope = settingsScope) {
    const { elEngine, meta } = getSettingsRowDom(kind);
    if (elEngine && elEngine.options && elEngine.options.length > 0) {
      return String(elEngine.value || '').trim();
    }
    const draft = getSettingsRowDraft(scope, meta.codexKey);
    if (draft.engine !== null && draft.engine !== undefined) {
      return String(draft.engine).trim();
    }
    return getSavedCodexEngineForScope(kind, scope);
  }

  function getEffectiveDraftEngineForRow(kind, scope = settingsScope) {
    const raw = readSettingsEngineValue(kind, scope);
    if (raw === 'codex' || raw === 'antigravity') return raw;
    return getGlobalCodexEngine(kind);
  }

  function getSettingsGroupsForKind(kind) {
    const norm = normalizeSettingsModeKind(kind);
    if (norm === 'worktree') return settingsWorktreeGroups;
    if (norm === 'review') return settingsReviewGroups;
    return settingsReadOnlyGroups;
  }

  function setSettingsGroupsForKind(kind, groups) {
    const norm = normalizeSettingsModeKind(kind);
    if (norm === 'worktree') settingsWorktreeGroups = groups;
    else if (norm === 'review') settingsReviewGroups = groups;
    else settingsReadOnlyGroups = groups;
  }

  function readSettingsSlotValue(kind) {
    const { meta, elModel, elTier } = getSettingsRowDom(kind);
    if (!elModel) return settingsScope === 'project' ? '' : 'inherit';
    if (elModel.value === '__follow_global__') return '';
    if (elModel.value === '__inherit__') return 'inherit';
    if (elTier && elTier.options && elTier.options.length > 0) return elTier.value;
    const groups = getSettingsGroupsForKind(meta.kind);
    const grp = groups.find((g) => g.key === elModel.value) || null;
    if (grp?.defaultValue !== undefined) return grp.defaultValue;
    return settingsScope === 'project' ? '' : 'inherit';
  }

  function readSettingsAgySlotValue(kind, scope = settingsScope) {
    const meta = getSettingsRowMeta(kind);
    if (getEffectiveDraftEngineForRow(kind, scope) !== 'codex') {
      return readSettingsSlotValue(kind);
    }
    const draft = getSettingsRowDraft(scope, meta.codexKey);
    if (draft.agyModel !== null && draft.agyModel !== undefined) {
      return String(draft.agyModel);
    }
    return getSavedSettingForScope(kind, scope);
  }

  function readSettingsCodexPair(kind, scope = settingsScope) {
    const { meta, elModel, elTier } = getSettingsRowDom(kind);
    if (getEffectiveDraftEngineForRow(kind, scope) === 'codex') {
      if (elModel && elModel.options && elModel.options.length > 0) {
        return {
          model: String(elModel.value || '').trim(),
          reasoningEffort:
            elTier && elTier.options && elTier.options.length > 0
              ? String(elTier.value || '').trim().toLowerCase()
              : '',
        };
      }
    }
    const draft = getSettingsRowDraft(scope, meta.codexKey);
    if (draft.codexModel !== null && draft.codexModel !== undefined) {
      return {
        model: String(draft.codexModel || '').trim(),
        reasoningEffort: String(draft.codexEffort || '').trim().toLowerCase(),
      };
    }
    return getSavedCodexModePair(kind, scope);
  }

  function buildUnifiedSettingsCodexPatch(activeScope = settingsScope) {
    const scope = activeScope === 'project' ? 'project' : 'global';
    const hasEngineDom = Boolean(
      typeof document !== 'undefined' &&
        (document.getElementById('set-worktree-engine')?.options ||
          document.getElementById('set-readonly-engine')?.options ||
          document.getElementById('set-review-engine')?.options),
    );
    const hasCodexCap = typeof supportsCodexEngine === 'function' && supportsCodexEngine();
    if (!hasEngineDom && !hasCodexCap) {
      return null;
    }
    const defaultEngines = {};
    const modeModels = {};
    for (const kind of ['worktree', 'readOnly', 'review']) {
      const meta = getSettingsRowMeta(kind);
      defaultEngines[meta.codexKey] = readSettingsEngineValue(kind, scope);
      modeModels[meta.codexKey] = readSettingsCodexPair(kind, scope);
    }
    return {
      defaultEngines,
      modeModels,
      defaultModel: '',
      defaultReasoningEffort: '',
    };
  }

  function getSavedSettingForScope(kind, scope) {
    const settings = loadedSettingsData?.settings || {};
    const eff = getCurrentEffectiveSettings();
    const scopeKey = loadedSettingsData?.scopeKey || eff.scopeKey || activeScopeKey || '';
    const normKind = normalizeSettingsModeKind(kind);
    if (scope === 'project') {
      const projEntry = (scopeKey && settings.projects?.[scopeKey]) || eff.project || {};
      const raw =
        normKind === 'worktree'
          ? projEntry.worktreeModel
          : normKind === 'review'
            ? projEntry.reviewModel
            : projEntry.readOnlyModel;
      return resolveSettingsOptionValue(raw || '');
    }
    const defs = settings.defaults || eff.global || {};
    const raw =
      normKind === 'worktree'
        ? defs.worktreeModel
        : normKind === 'review'
          ? defs.reviewModel
          : defs.readOnlyModel;
    return resolveSettingsOptionValue(raw || 'inherit') || 'inherit';
  }

  function isSettingsDraftDirty() {
    if (!settingsScreenOpen) return false;
    for (const kind of ['worktree', 'readOnly', 'review']) {
      const { elEngine } = getSettingsRowDom(kind);
      if (
        elEngine &&
        elEngine.options &&
        elEngine.options.length > 0 &&
        readSettingsEngineValue(kind, settingsScope) !==
          getSavedCodexEngineForScope(kind, settingsScope)
      ) {
        return true;
      }
      if (getEffectiveDraftEngineForRow(kind, settingsScope) === 'codex') {
        const savedPair = getSavedCodexModePair(kind, settingsScope);
        const draftPair = readSettingsCodexPair(kind, settingsScope);
        if (
          draftPair.model !== savedPair.model ||
          draftPair.reasoningEffort !== savedPair.reasoningEffort
        ) {
          return true;
        }
      } else if (readSettingsSlotValue(kind) !== getSavedSettingForScope(kind, settingsScope)) {
        return true;
      }
    }
    return false;
  }

  function isSettingsSlotFollowingCoordinator(kind) {
    if (getEffectiveDraftEngineForRow(kind, settingsScope) === 'codex') {
      return false;
    }
    const val = readSettingsSlotValue(kind);
    if (String(val || '').toLowerCase() === 'inherit') return true;
    if (settingsScope === 'project' && !val) {
      const eff = getCurrentEffectiveSettings();
      const normKind = normalizeSettingsModeKind(kind);
      const globalRaw =
        normKind === 'worktree'
          ? eff.global?.worktreeModel
          : normKind === 'review'
            ? eff.global?.reviewModel
            : eff.global?.readOnlyModel;
      return !globalRaw || String(globalRaw).toLowerCase() === 'inherit';
    }
    return false;
  }

  function syncSettingsInheritHint() {
    if (!elSettingsScreen) return;
    const t = L();
    const coordName = getCoordinatorModelDisplayName();
    const wtFollows = isSettingsSlotFollowingCoordinator('worktree');
    const roFollows = isSettingsSlotFollowingCoordinator('readOnly');
    const revFollows = isSettingsSlotFollowingCoordinator('review');
    const anyFollows = wtFollows || roFollows || revFollows;
    const isInitialLoading = !loadedSettingsData && !coordName;
    const noteText = coordName ? t.settingsInheritActiveNote(coordName) : t.settingsInheritDraftNote;

    if (elSetWorktree) {
      elSetWorktree.title = wtFollows && !isInitialLoading ? noteText : '';
    }
    if (elSetReadOnly) {
      elSetReadOnly.title = roFollows && !isInitialLoading ? noteText : '';
    }
    if (elSetReview) {
      elSetReview.title = revFollows && !isInitialLoading ? noteText : '';
    }
    if (elSettingsInheritNote) {
      const showNote = anyFollows && !isInitialLoading;
      elSettingsInheritNote.hidden = !showNote;
      elSettingsInheritNote.classList.toggle('is-draft', showNote && !coordName);
      elSettingsInheritNote.textContent = showNote ? noteText : '';
    }
  }

  function syncSettingsRowHint(kind) {
    const t = L();
    const { meta, elDesc } = getSettingsRowDom(kind);
    if (!elDesc) return;
    const effEngine = getEffectiveDraftEngineForRow(kind, settingsScope);
    if (effEngine !== 'codex') {
      elDesc.textContent =
        meta.kind === 'review'
          ? t.settingsReviewDesc
          : meta.kind === 'readOnly'
            ? t.settingsReadOnlyDesc
            : t.settingsWorktreeDesc;
      return;
    }
    const pair = readSettingsCodexPair(kind, settingsScope);
    let displayModelText = '';
    if (settingsScope === 'project' && !pair.model) {
      const globalPair = getSavedCodexModePair(kind, 'global');
      const gEff = pair.reasoningEffort || globalPair.reasoningEffort || '';
      const resolvedGlobalLabel = formatCodexAutoDisplayForMode(
        {
          modeModels: {
            [meta.codexKey]: {
              model: globalPair.model,
              reasoningEffort: gEff,
            },
          },
          defaultModel: '',
          defaultReasoningEffort: '',
        },
        meta.codexKey,
      );
      displayModelText = t.settingsFollowGlobal(resolvedGlobalLabel);
    } else {
      displayModelText = formatCodexAutoDisplayForMode(
        {
          modeModels: { [meta.codexKey]: pair },
          defaultModel: '',
          defaultReasoningEffort: '',
        },
        meta.codexKey,
      );
      if (settingsScope === 'project' && pair.model && !pair.reasoningEffort) {
        displayModelText = `${displayModelText} - ${t.codexEffortFollowConfig}`;
      }
    }
    const probe = typeof lastCodexProbe !== 'undefined' ? lastCodexProbe : null;
    const src = String(probe?.modelsSource || '').trim();
    const srcLabel =
      src === 'cache'
        ? t.codexCatalogSrcCache
        : src === 'bundled'
          ? t.codexCatalogSrcBundled
          : src === 'config'
            ? t.codexCatalogSrcConfig
            : '';
    elDesc.textContent = t.codexModeRowDesc
      ? t.codexModeRowDesc(displayModelText, srcLabel)
      : `${t.fEngineCodex}: ${displayModelText}`;
  }

  function syncSettingsActionState() {
    if (!elSettingsScreen) return;
    const t = L();
    const eff = getCurrentEffectiveSettings();
    let hasDraftOverride = false;
    for (const kind of ['worktree', 'readOnly', 'review']) {
      if (settingsScope === 'project') {
        const eng = readSettingsEngineValue(kind, 'project');
        if (eng) {
          hasDraftOverride = true;
          break;
        }
        if (getEffectiveDraftEngineForRow(kind, 'project') === 'codex') {
          const pair = readSettingsCodexPair(kind, 'project');
          if (pair.model || pair.reasoningEffort) {
            hasDraftOverride = true;
            break;
          }
        } else if (readSettingsSlotValue(kind)) {
          hasDraftOverride = true;
          break;
        }
      }
    }
    if (elBtnSettingsReset && !settingsSaving) {
      elBtnSettingsReset.textContent =
        settingsScope === 'project' ? t.settingsResetProject : t.settingsResetGlobal;
      const hasBackendOverride = Boolean(eff.hasProjectOverride || eff.codex?.hasModeOverride);
      elBtnSettingsReset.disabled =
        settingsScope === 'project' && !hasBackendOverride && !hasDraftOverride;
    }
    syncSettingsInheritHint();
  }

  function populateSettingsEngineSelect(elEngine, kind, scope, targetVal) {
    if (!elEngine || !('options' in elEngine)) return;
    const t = L();
    const globalEng = getGlobalCodexEngine(kind);
    const globalEngLabel = globalEng === 'codex' ? t.fEngineCodex : t.fEngineAgy;
    const opts = [];
    const validValues = scope === 'project' ? ['', 'antigravity', 'codex'] : ['antigravity', 'codex'];
    if (scope === 'project') {
      opts.push(`<option value="">${esc(t.codexEngFollowGlobal(globalEngLabel))}</option>`);
    }
    opts.push(`<option value="antigravity">${esc(t.fEngineAgy)}</option>`);
    opts.push(`<option value="codex">${esc(t.fEngineCodex)}</option>`);
    elEngine.innerHTML = opts.join('');
    elEngine.value = validValues.includes(targetVal) ? targetVal : scope === 'project' ? '' : 'antigravity';
  }

  function populateSettingsCodexEffortSelect(elTier, kind, scope, selectedModel, desiredEffort) {
    if (!elTier) return;
    const t = L();
    const probe = typeof lastCodexProbe !== 'undefined' ? lastCodexProbe : null;
    const globalPair = scope === 'project' ? getSavedCodexModePair(kind, 'global') : null;
    const fallbackSlug =
      (scope === 'project' && globalPair?.model ? globalPair.model : '') ||
      String(probe?.config?.model || '').trim();
    const cleanDesired = String(desiredEffort || '').trim().toLowerCase();
    const levels = getSupportedCodexEffortsForSlug(selectedModel, fallbackSlug, cleanDesired);
    let autoLabel = t.codexEffortFollowConfig;
    if (scope === 'project' && !String(selectedModel || '').trim()) {
      const globalEffLabel = globalPair?.reasoningEffort
        ? formatCodexEffortDisplay(globalPair.reasoningEffort)
        : t.codexEffortFollowConfig;
      autoLabel = t.codexEngFollowGlobal(globalEffLabel);
    }
    elTier.innerHTML = [
      `<option value="">${esc(autoLabel)}</option>`,
      ...levels.map(
        (lv) => `<option value="${esc(lv)}">${esc(formatCodexEffortDisplay(lv) || lv)}</option>`,
      ),
    ].join('');
    elTier.disabled = false;
    elTier.value = cleanDesired && levels.includes(cleanDesired) ? cleanDesired : '';
  }

  function populateSettingsCodexModelPair(kind, scope, targetPair = {}) {
    const { elModel, elTier } = getSettingsRowDom(kind);
    if (!elModel) return;
    const t = L();
    const probe = typeof lastCodexProbe !== 'undefined' ? lastCodexProbe : null;
    const models = getCodexCatalogModelsList();
    const cfgModel = String(probe?.config?.model || '').trim();
    let autoLabel = t.codexDefaultModelAuto(
      cfgModel ? formatCodexModelWithEffortLabel(cfgModel, '') : '',
    );
    if (scope === 'project') {
      const globalPair = getSavedCodexModePair(kind, 'global');
      const globalModelDisplay = globalPair.model
        ? formatCodexModelWithEffortLabel(globalPair.model, '')
        : cfgModel
          ? t.codexDefaultModelAuto(formatCodexModelWithEffortLabel(cfgModel, ''))
          : t.codexConfigTomlLabel || t.codexDefaultModelAuto('');
      autoLabel = t.settingsFollowGlobal(globalModelDisplay);
    }
    const slugSet = new Set(['']);
    const optHtml = [`<option value="">${esc(autoLabel)}</option>`];
    for (const m of models) {
      if (!m || !m.slug || slugSet.has(m.slug)) continue;
      slugSet.add(m.slug);
      optHtml.push(
        `<option value="${esc(m.slug)}">${esc(sanitizeModelDisplayText(m.displayName || m.slug))}</option>`,
      );
    }
    const targetSlug = String(targetPair.model || '').trim();
    if (targetSlug && !slugSet.has(targetSlug)) {
      slugSet.add(targetSlug);
      optHtml.push(
        `<option value="${esc(targetSlug)}">${esc(formatModelDisplay(targetSlug) || targetSlug)}</option>`,
      );
    }
    elModel.innerHTML = optHtml.join('');
    elModel.value = targetSlug;
    populateSettingsCodexEffortSelect(
      elTier,
      kind,
      scope,
      elModel.value || '',
      String(targetPair.reasoningEffort || '').trim().toLowerCase(),
    );
  }

  function getGlobalAgyLabelForMode(kind) {
    const eff = getCurrentEffectiveSettings();
    const normKind = normalizeSettingsModeKind(kind);
    const globalRaw =
      normKind === 'review'
        ? eff.global?.reviewModel || 'inherit'
        : normKind === 'readOnly'
          ? eff.global?.readOnlyModel || 'inherit'
          : eff.global?.worktreeModel || 'inherit';
    if (String(globalRaw).toLowerCase() === 'inherit') {
      return resolveSettingsModelDisplay('inherit', { compactInherit: true });
    }
    const labelProp =
      normKind === 'review'
        ? 'reviewModelLabel'
        : normKind === 'readOnly'
          ? 'readOnlyModelLabel'
          : 'worktreeModelLabel';
    return eff.global?.[labelProp] || resolveSettingsModelDisplay(globalRaw);
  }

  function renderSingleSettingsRow(kind, { syncInputs = false, preserveDrafts = true } = {}) {
    const t = L();
    const { meta, elEngine, elModel, elTier } = getSettingsRowDom(kind);
    const draft = getSettingsRowDraft(settingsScope, meta.codexKey);
    const savedEngine = getSavedCodexEngineForScope(kind, settingsScope);
    const savedAgyVal = getSavedSettingForScope(kind, settingsScope);
    const savedCodexPair = getSavedCodexModePair(kind, settingsScope);

    let engineVal = savedEngine;
    let agyTarget = savedAgyVal;
    let codexTarget = { ...savedCodexPair };

    if (!syncInputs && preserveDrafts) {
      if (elEngine && elEngine.options && elEngine.options.length > 0) {
        engineVal = String(elEngine.value || '').trim();
      } else if (draft.engine !== null && draft.engine !== undefined) {
        engineVal = String(draft.engine).trim();
      }
      const prevRendered =
        draft.lastRenderedEngine ||
        (engineVal === 'codex' || engineVal === 'antigravity'
          ? engineVal
          : getGlobalCodexEngine(kind));
      if (prevRendered === 'codex') {
        if (elModel && elModel.options && elModel.options.length > 0) {
          draft.codexModel = String(elModel.value || '').trim();
        }
        if (elTier && elTier.options && elTier.options.length > 0) {
          draft.codexEffort = String(elTier.value || '').trim().toLowerCase();
        }
      } else if (elModel && elModel.options && elModel.options.length > 0) {
        draft.agyModel = readSettingsSlotValue(kind);
      }
      if (draft.agyModel !== null && draft.agyModel !== undefined) {
        agyTarget = String(draft.agyModel);
      }
      if (draft.codexModel !== null && draft.codexModel !== undefined) {
        codexTarget = {
          model: String(draft.codexModel || '').trim(),
          reasoningEffort: String(draft.codexEffort || '').trim().toLowerCase(),
        };
      }
    } else {
      draft.engine = engineVal;
      draft.agyModel = savedAgyVal;
      draft.codexModel = savedCodexPair.model;
      draft.codexEffort = savedCodexPair.reasoningEffort;
    }

    if (elEngine) {
      populateSettingsEngineSelect(elEngine, kind, settingsScope, engineVal);
      engineVal = String(elEngine.value || '').trim();
    }
    draft.engine = engineVal;
    const effEngine =
      engineVal === 'codex' || engineVal === 'antigravity' ? engineVal : getGlobalCodexEngine(kind);

    if (effEngine === 'codex') {
      setSettingsGroupsForKind(kind, []);
      populateSettingsCodexModelPair(kind, settingsScope, codexTarget);
    } else {
      const globalAgyLabel = getGlobalAgyLabelForMode(kind);
      const baseGroups = buildSettingsSlotGroups(
        settingsScope,
        settingsScope === 'project' ? t.settingsFollowGlobal(globalAgyLabel) : '',
      );
      const nextGroups = populateSettingsModelPair(elModel, elTier, baseGroups, agyTarget);
      setSettingsGroupsForKind(kind, nextGroups);
    }
    draft.lastRenderedEngine = effEngine;
    syncSettingsRowHint(kind);
  }

  function onSettingsRowEngineChange(kind) {
    settingsDirtyByUser = true;
    const { meta, elEngine, elModel, elTier } = getSettingsRowDom(kind);
    const draft = getSettingsRowDraft(settingsScope, meta.codexKey);
    const prevRendered = draft.lastRenderedEngine || getGlobalCodexEngine(kind);
    if (prevRendered === 'codex') {
      if (elModel && elModel.options?.length > 0) {
        draft.codexModel = String(elModel.value || '').trim();
      }
      if (elTier && elTier.options?.length > 0) {
        draft.codexEffort = String(elTier.value || '').trim().toLowerCase();
      }
    } else if (elModel && elModel.options?.length > 0) {
      draft.agyModel = readSettingsSlotValue(kind);
    }
    const nextEngineVal = elEngine ? String(elEngine.value || '').trim() : '';
    draft.engine = nextEngineVal;
    const nextEffEngine =
      nextEngineVal === 'codex' || nextEngineVal === 'antigravity'
        ? nextEngineVal
        : getGlobalCodexEngine(kind);
    if (nextEffEngine === 'codex') {
      const targetPair =
        draft.codexModel !== null && draft.codexModel !== undefined
          ? { model: draft.codexModel, reasoningEffort: draft.codexEffort || '' }
          : getSavedCodexModePair(kind, settingsScope);
      setSettingsGroupsForKind(kind, []);
      populateSettingsCodexModelPair(kind, settingsScope, targetPair);
      if (typeof loadCodexProbe === 'function') {
        loadCodexProbe(false);
      }
    } else {
      const targetAgy =
        draft.agyModel !== null && draft.agyModel !== undefined
          ? String(draft.agyModel)
          : getSavedSettingForScope(kind, settingsScope);
      const t = L();
      const baseGroups = buildSettingsSlotGroups(
        settingsScope,
        settingsScope === 'project' ? t.settingsFollowGlobal(getGlobalAgyLabelForMode(kind)) : '',
      );
      const nextGroups = populateSettingsModelPair(elModel, elTier, baseGroups, targetAgy);
      setSettingsGroupsForKind(kind, nextGroups);
    }
    draft.lastRenderedEngine = nextEffEngine;
    syncSettingsRowHint(kind);
    syncSettingsActionState();
  }

  function onSettingsRowModelChange(kind) {
    settingsDirtyByUser = true;
    const { meta, elModel, elTier } = getSettingsRowDom(kind);
    const draft = getSettingsRowDraft(settingsScope, meta.codexKey);
    const effEngine = getEffectiveDraftEngineForRow(kind, settingsScope);
    if (effEngine === 'codex') {
      draft.codexModel = elModel ? String(elModel.value || '').trim() : '';
      populateSettingsCodexEffortSelect(elTier, kind, settingsScope, draft.codexModel, '');
      draft.codexEffort = elTier ? String(elTier.value || '').trim().toLowerCase() : '';
    } else {
      const groups = getSettingsGroupsForKind(meta.kind);
      const grp = elModel ? groups.find((g) => g.key === elModel.value) || null : null;
      populateSettingsTierSelect(elTier, grp, grp?.defaultValue ?? '');
      draft.agyModel = readSettingsSlotValue(kind);
    }
    syncSettingsRowHint(kind);
    syncSettingsActionState();
  }

  function onSettingsRowTierChange(kind) {
    settingsDirtyByUser = true;
    const { meta, elTier } = getSettingsRowDom(kind);
    const draft = getSettingsRowDraft(settingsScope, meta.codexKey);
    if (getEffectiveDraftEngineForRow(kind, settingsScope) === 'codex') {
      draft.codexEffort = elTier ? String(elTier.value || '').trim().toLowerCase() : '';
    } else {
      draft.agyModel = readSettingsSlotValue(kind);
    }
    syncSettingsRowHint(kind);
    syncSettingsActionState();
  }

  function renderSettingsScreen(syncInputs = false) {
    if (!elSettingsScreen) return;
    const t = L();
    const eff = getCurrentEffectiveSettings();
    const scopeKey = loadedSettingsData?.scopeKey || eff.scopeKey || activeScopeKey || '';
    const hasScope = Boolean(scopeKey);
    if (!hasScope && settingsScope === 'project') {
      settingsScope = 'global';
    }
    if (syncInputs) {
      resetSettingsRowDrafts(settingsScope);
    }

    document.getElementById('lbl-settings-back').textContent = t.settingsBack;
    document.getElementById('settings-title').textContent = t.settingsTitle;
    if (elSettingsScopeToggle) {
      elSettingsScopeToggle.hidden = !hasScope;
    }
    if (elBtnScopeGlobal && elBtnScopeProject) {
      const isGlobal = settingsScope !== 'project';
      elBtnScopeGlobal.textContent = t.settingsScopeGlobal;
      elBtnScopeProject.textContent = t.settingsScopeProject;
      elBtnScopeGlobal.classList.toggle('active', isGlobal);
      elBtnScopeProject.classList.toggle('active', !isGlobal);
      elBtnScopeGlobal.setAttribute('aria-selected', isGlobal ? 'true' : 'false');
      elBtnScopeProject.setAttribute('aria-selected', isGlobal ? 'false' : 'true');
    }

    const projLabel =
      eff.projectName ||
      lastSnap?.projectName ||
      eff.scopeLabel ||
      lastSnap?.scopeTitle ||
      lastSnap?.projectLabel ||
      (workspace ? workspace.split(/[\\/]/).filter(Boolean).pop() : '') ||
      scopeKey;
    document.getElementById('lbl-settings-scope-kicker').textContent =
      settingsScope === 'project' ? t.settingsScopeKickerProject : t.settingsScopeKickerGlobal;
    const scopePill = document.getElementById('settings-scope-pill');
    if (scopePill) {
      scopePill.hidden = settingsScope !== 'project' || !projLabel;
      scopePill.textContent = projLabel;
      scopePill.title = scopeKey && scopeKey !== projLabel ? `${projLabel} — ${scopeKey}` : scopeKey || projLabel;
    }
    document.getElementById('lbl-settings-scope-desc').textContent =
      settingsScope === 'project' ? t.settingsProjectHint(projLabel) : t.settingsGlobalHint;

    document.getElementById('lbl-settings-models-hdr').textContent = t.settingsModelsHdr;
    if (elBtnSettingsRefreshModels) {
      elBtnSettingsRefreshModels.title = t.settingsRefreshModelsTip;
      elBtnSettingsRefreshModels.setAttribute('aria-label', t.settingsRefreshModelsTip);
    }
    document.getElementById('lbl-set-worktree').textContent = t.settingsWorktreeLabel;
    document.getElementById('lbl-set-readonly').textContent = t.settingsReadOnlyLabel;
    const lblSetReview = document.getElementById('lbl-set-review');
    if (lblSetReview) lblSetReview.textContent = t.settingsReviewLabel;
    const engColText = t.settingsEngineColLabel || 'Engine';
    for (const kind of ['worktree', 'readOnly', 'review']) {
      const m = getSettingsRowMeta(kind);
      const lblEng = document.getElementById(m.engineLabelElId);
      if (lblEng) lblEng.textContent = engColText;
      const lblMod = document.getElementById(m.modelLabelElId);
      if (lblMod) lblMod.textContent = t.settingsModelColLabel;
      const lblTier = document.getElementById(m.tierLabelElId);
      if (lblTier) lblTier.textContent = t.settingsTierColLabel;
    }

    if (elBtnSettingsSave && !settingsSaving) {
      elBtnSettingsSave.textContent = t.settingsSave;
    }

    renderSingleSettingsRow('worktree', { syncInputs });
    renderSingleSettingsRow('readOnly', { syncInputs });
    renderSingleSettingsRow('review', { syncInputs });

    syncSettingsActionState();
    if (typeof renderWatchdogSettingsCard === 'function') {
      renderWatchdogSettingsCard(syncInputs);
    }
    if (typeof renderCodexSettingsCard === 'function') {
      renderCodexSettingsCard(syncInputs);
    }
    if (typeof renderInstallGuardSettingsCard === 'function') {
      renderInstallGuardSettingsCard();
    }
  }

  async function loadSettingsData({ syncInputs = false, forceRefresh = false } = {}) {
    if (settingsLoadInFlight && !forceRefresh) {
      return settingsLoadInFlight;
    }
    const req = (async () => {
      try {
        await syncHostConversationScope();
        const qs = new URLSearchParams(
          buildScopePayload(forceRefresh ? { refresh: '1' } : {}),
        );
        const url = `/api/settings?${qs}`;
        const { data } = await fetchJsonWithTimeout(
          url,
          { method: 'GET' },
          { timeoutMs: API_READ_TIMEOUT_MS },
        );
        if (data?.locale) applyLocale(data.locale);
        inspectServerInfo(data, { expectServerInfo: Boolean(data?.ok) });
        if (data?.ok) {
          lastSettingsAutoLoadAt = Date.now();
          settingsNeedsRefresh = false;
          loadedSettingsData = {
            settings: data.settings,
            effective: data.effective,
            scopeKey: data.scopeKey || data.effective?.scopeKey || '',
            coordinatorModelDisplayName:
              data.coordinatorModelDisplayName || data.effective?.coordinatorModelDisplayName || '',
            coordinatorModel: data.coordinatorModel || data.effective?.coordinatorModel || '',
          };
          if (typeof syncDispatchModelSelectForState === 'function') {
            syncDispatchModelSelectForState({ onlyIfChanged: true });
          } else if (typeof populateDispatchModelSelect === 'function') {
            populateDispatchModelSelect();
          }
          if (settingsScreenOpen) {
            renderSettingsScreen(syncInputs);
          }
          return true;
        }
      } catch {
        // Keep cached/default settings if endpoint is temporarily busy
      } finally {
        if (settingsLoadInFlight === req) {
          settingsLoadInFlight = null;
        }
      }
      return false;
    })();
    settingsLoadInFlight = req;
    return req;
  }

  function openSettingsScreen() {
    if (!elSettingsScreen) return;
    if (typeof openThreadId !== 'undefined' && openThreadId) {
      closeThreadDrawer({ refresh: false });
    }
    if (typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId) {
      if (typeof closeThreadDrawer === 'function') closeThreadDrawer({ refresh: false });
    }
    if (typeof resetExternalCodexState === 'function') {
      resetExternalCodexState({ closePreview: false });
    }
    closeModelMenu({ restoreHeader: false });
    clearToast({ target: 'board' });
    boardScrollTop = elBoardBody.scrollTop;
    settingsScreenOpen = true;
    if (typeof syncLiveDurationTimer === 'function') syncLiveDurationTimer();
    settingsDirtyByUser = false;
    wdDirtyByUser = false;
    codexDirtyByUser = false;
    if (typeof resetSettingsRowDrafts === 'function') {
      resetSettingsRowDrafts();
    }
    if (elSettingsErr) {
      elSettingsErr.hidden = true;
      elSettingsErr.textContent = '';
    }
    if (elWdSettingsErr) {
      elWdSettingsErr.hidden = true;
      elWdSettingsErr.textContent = '';
    }
    clearUpdateCardNotice();
    elBoardScreen.hidden = true;
    elThreadScreen.hidden = true;
    const wasSettingsHidden = Boolean(elSettingsScreen.hidden);
    elSettingsScreen.hidden = false;
    if (!wasSettingsHidden) {
      elSettingsScreen.classList.remove('screen-slide');
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => elSettingsScreen.classList.add('screen-slide'));
      } else {
        elSettingsScreen.classList.add('screen-slide');
      }
    } else {
      elSettingsScreen.classList.add('screen-slide');
    }

    renderSettingsScreen(true);
    renderUpdateCard();
    loadSelectableModels(false);
    loadSettingsData({ syncInputs: true });
    loadPluginUpdateStatus({ bg: true });
    if (typeof loadCodexProbe === 'function') {
      loadCodexProbe(false);
    }
  }

  function closeSettingsScreen() {
    if (!elSettingsScreen) return;
    clearToast({ target: 'settings' });
    settingsScreenOpen = false;
    elSettingsScreen.hidden = true;
    elBoardScreen.hidden = false;
    elBoardBody.scrollTop = boardScrollTop;
    if (typeof syncDispatchModelSelectForState === 'function') {
      syncDispatchModelSelectForState({ onlyIfChanged: true });
    } else if (typeof populateDispatchModelSelect === 'function') {
      populateDispatchModelSelect();
    }
    if (typeof syncLiveDurationTimer === 'function') syncLiveDurationTimer();
    refreshBoard(true);
  }

  async function submitSettingsSave(reset = false) {
    if (settingsSaving) return;
    const t = L();
    const scopeKey =
      loadedSettingsData?.scopeKey || loadedSettingsData?.effective?.scopeKey || activeScopeKey || '';
    const activeScope = settingsScope === 'project' && scopeKey ? 'project' : 'global';
    settingsSaving = true;
    if (elSettingsErr) {
      elSettingsErr.hidden = true;
      elSettingsErr.textContent = '';
    }
    elBtnSettingsSave.disabled = true;
    elBtnSettingsReset.disabled = true;
    if (!reset) elBtnSettingsSave.textContent = t.settingsSaving;

    try {
      await syncHostConversationScope();
      const prevScopeKey = loadedSettingsData?.scopeKey || '';
      const payload = buildScopePayload({
        scope: activeScope,
        section: 'models',
        ...(scopeKey ? { workspaceKey: scopeKey } : {}),
        reset,
      });
      if (!reset) {
        const readAgy = (kind) =>
          typeof readSettingsAgySlotValue === 'function'
            ? readSettingsAgySlotValue(kind, activeScope)
            : readSettingsSlotValue(kind);
        payload.worktreeModel = readAgy('worktree');
        payload.readOnlyModel = readAgy('readOnly');
        payload.reviewModel = readAgy('review');
        const codexPatch =
          typeof buildUnifiedSettingsCodexPatch === 'function'
            ? buildUnifiedSettingsCodexPatch(activeScope)
            : null;
        if (codexPatch) {
          payload.codex = codexPatch;
        }
        const payloadLabels = {};
        for (const val of [payload.worktreeModel, payload.readOnlyModel, payload.reviewModel]) {
          const cleanVal = String(val || '').trim();
          if (!cleanVal || cleanVal.toLowerCase() === 'inherit') continue;
          const catHit =
            typeof getModelByIdFromCatalog === 'function'
              ? getModelByIdFromCatalog(cleanVal)
              : null;
          const savedLbl =
            typeof loadedSettingsData !== 'undefined'
              ? loadedSettingsData?.settings?.labels?.[cleanVal]
              : '';
          const rawLbl = String(catHit?.label || savedLbl || '').trim();
          if (rawLbl) {
            const cleanLbl =
              typeof sanitizeModelDisplayText === 'function'
                ? sanitizeModelDisplayText(rawLbl)
                : rawLbl.replace(/\s*\u00b7+\s*/g, ' - ').trim();
            if (cleanLbl) payloadLabels[cleanVal] = cleanLbl;
          }
        }
        if (Object.keys(payloadLabels).length > 0) {
          payload.labels = payloadLabels;
        }
      }
      const res = await postApi(
        '/api/settings_save',
        '/api/settings_save_get',
        payload,
        { timeoutMs: API_WRITE_TIMEOUT_MS, expectServerInfo: true },
      );
      if (!res?.ok) {
        const msg = res?.error || t.settingsSaveErr;
        if (elSettingsErr) {
          elSettingsErr.hidden = false;
          elSettingsErr.textContent = msg;
        }
        flashToast(msg, 'err', 3600);
        return;
      }
      const nextScopeKey =
        activeScope === 'global' && prevScopeKey
          ? prevScopeKey
          : res.scopeKey || res.effective?.scopeKey || scopeKey;
      loadedSettingsData = {
        settings: res.settings,
        effective: res.effective,
        scopeKey: nextScopeKey,
        coordinatorModelDisplayName:
          res.coordinatorModelDisplayName ||
          res.effective?.coordinatorModelDisplayName ||
          (res.degraded ? loadedSettingsData?.coordinatorModelDisplayName || '' : ''),
        coordinatorModel:
          res.coordinatorModel ||
          res.effective?.coordinatorModel ||
          (res.degraded ? loadedSettingsData?.coordinatorModel || '' : ''),
      };
      settingsDirtyByUser = false;
      if (typeof resetSettingsRowDrafts === 'function') {
        resetSettingsRowDrafts(activeScope);
      }
      if (typeof syncDispatchModelSelectForState === 'function') {
        syncDispatchModelSelectForState({ onlyIfChanged: true });
      } else if (typeof populateDispatchModelSelect === 'function') {
        populateDispatchModelSelect();
      }
      renderSettingsScreen(true);
      if (res.degraded) {
        loadSettingsData({ syncInputs: false });
      }
      flashToast(
        reset
          ? activeScope === 'project'
            ? t.settingsClearedProjectToast
            : t.settingsResetToast
          : t.settingsSavedToast,
      );
    } catch (err) {
      const msg = err?.message || t.settingsSaveErr;
      if (elSettingsErr) {
        elSettingsErr.hidden = false;
        elSettingsErr.textContent = msg;
      }
      flashToast(msg, 'err', 3600);
    } finally {
      settingsSaving = false;
      elBtnSettingsSave.disabled = false;
      elBtnSettingsSave.textContent = L().settingsSave;
      syncSettingsActionState();
    }
  }

  async function loadSelectableModels(force = false) {
    const now = Date.now();
    if (!force && selectableModels.length > 0 && now - selectableModelsLoadedAt < 45_000) {
      return selectableModels;
    }
    if (selectableModelsPromise && !force) return selectableModelsPromise;
    selectableModelsLoading = true;
    if (modelMenuOpen) renderModelMenu();

    const req = (async () => {
      try {
        const qs = force ? '?refresh=1' : '';
        const url = `/api/models${qs}`;
        const { data } = await fetchJsonWithTimeout(
          url,
          { method: 'GET' },
          { timeoutMs: API_READ_TIMEOUT_MS },
        );
        if (data?.locale) applyLocale(data.locale);
        if (Array.isArray(data?.models)) {
          selectableModels = data.models;
          selectableModelsLoadedAt = Date.now();
          if (typeof syncDispatchModelSelectForState === 'function') {
            syncDispatchModelSelectForState({ onlyIfChanged: true });
          } else if (typeof populateDispatchModelSelect === 'function') {
            populateDispatchModelSelect();
          }
          if (settingsScreenOpen) renderSettingsScreen(!settingsDirtyByUser);
        }
      } catch {
        // Keep fallback options if /api/models is temporarily unavailable
      } finally {
        selectableModelsLoading = false;
        selectableModelsPromise = null;
        if (modelMenuOpen) renderModelMenu();
      }
      return selectableModels;
    })();
    selectableModelsPromise = req;
    return req;
  }

  function matchesLiveThreadModel(m, th) {
    if (!m || !th) return false;
    const isCodexItem = Boolean(
      m.isCodex ||
        String(th.engine || '').toLowerCase() === 'codex' ||
        String(th.conversationId || '').startsWith('codex:'),
    );
    if (isCodexItem) {
      const liveSlug = String(th.codex?.model || th.resolvedModel || th.model || '').trim();
      const liveEffort = String(th.codex?.reasoningEffort || '').trim().toLowerCase();
      const itemSlug = String(m.modelId || m.id || '').replace(/^codex:/i, '').split('@')[0].trim();
      const itemEffort = String(m.reasoningEffort || '').trim().toLowerCase();
      if (!liveSlug || !itemSlug || liveSlug.toLowerCase() !== itemSlug.toLowerCase()) return false;
      if (liveEffort) return liveEffort === itemEffort;
      if (!itemEffort) return true;
      if (m.isDefault) return true;
      const catalogDefaultEffort = String(
        (typeof lastCodexProbe !== 'undefined' &&
          (lastCodexProbe?.config?.model_reasoning_effort ||
            lastCodexProbe?.config?.modelReasoningEffort)) ||
          th.codex?.defaultReasoningEffort ||
          '',
      )
        .trim()
        .toLowerCase();
      if (catalogDefaultEffort) return itemEffort === catalogDefaultEffort;
      const activeList =
        typeof getEffectiveCatalogForThread === 'function' ? getEffectiveCatalogForThread(th) : [];
      const siblings = activeList.filter(
        (x) =>
          String(x?.modelId || x?.id || '')
            .replace(/^codex:/i, '')
            .split('@')[0]
            .trim()
            .toLowerCase() === itemSlug.toLowerCase(),
      );
      if (siblings.length > 0 && !siblings.some((x) => x.isDefault)) {
        const med =
          siblings.find((x) => String(x.reasoningEffort || '').trim().toLowerCase() === 'medium') ||
          siblings[0];
        return Boolean(
          med && String(med.reasoningEffort || '').trim().toLowerCase() === itemEffort,
        );
      }
      return false;
    }
    if (th.modelEnum && m.modelEnum && m.modelEnum === th.modelEnum) return true;
    const resolvedRef = String(
      th.resolvedModel || (!th.modelDisplayName ? th.model || '' : ''),
    ).trim();
    if (resolvedRef) {
      const resLow = resolvedRef.toLowerCase();
      const resUntiered = resLow.replace(/-tiered-/g, '-');
      for (const candidateId of [m.modelId, m.id]) {
        if (!candidateId) continue;
        const cidLow = String(candidateId).toLowerCase();
        if (
          cidLow === resLow ||
          cidLow === resUntiered ||
          cidLow.replace(/-tiered-/g, '-') === resUntiered
        ) {
          return true;
        }
      }
      if (m.modelEnum && m.modelEnum === resolvedRef) return true;
    }
    const liveLabel = sanitizeModelDisplayText(
      th.modelDisplayName || formatModelDisplay(th.resolvedModel || th.model),
    );
    if (!liveLabel) return false;
    const mLabel = sanitizeModelDisplayText(m.label || '');
    if (mLabel && mLabel === liveLabel) return true;
    return Boolean(
      isSameModelVariant(liveLabel, m.modelId || m.id || mLabel) ||
        (mLabel && isSameModelVariant(liveLabel, mLabel)),
    );
  }

  function isModelActiveForThread(m, th) {
    if (!m || !th) return false;
    const pending = pendingModelByThread.get(th.threadId);
    if (pending) {
      if (pending.isCodex || m.isCodex) {
        return Boolean(pending.id && m.id && String(pending.id) === String(m.id));
      }
      if (pending.modelEnum && m.modelEnum) return m.modelEnum === pending.modelEnum;
      return (
        (pending.id && (m.id === pending.id || m.modelId === pending.id)) ||
        (pending.modelId && (m.modelId === pending.modelId || m.id === pending.modelId)) ||
        (pending.label &&
          sanitizeModelDisplayText(m.label) === sanitizeModelDisplayText(pending.label))
      );
    }
    return matchesLiveThreadModel(m, th);
  }

  function getCodexComposerCatalog(th = null) {
    const rawModels =
      typeof getCodexCatalogModelsList === 'function' ? getCodexCatalogModelsList() : [];
    const fmtEffort =
      typeof formatCodexEffortDisplay === 'function'
        ? formatCodexEffortDisplay
        : (e) => String(e || '').trim();
    const list = [];
    const seenSlugs = new Set();
    const pushModelEntry = (slug, displayName, description, levels, defLevel) => {
      if (!slug || seenSlugs.has(slug)) return;
      seenSlugs.add(slug);
      const baseTitle = sanitizeModelDisplayText(displayName || formatModelDisplay(slug));
      const cleanLevels =
        Array.isArray(levels) && levels.length > 0
          ? levels.map((lv) => String(lv?.effort || lv || '').trim().toLowerCase()).filter(Boolean)
          : [];
      if (cleanLevels.length === 0) {
        list.push({
          id: `codex:${slug}`,
          modelId: slug,
          reasoningEffort: '',
          familyName: baseTitle,
          thinkingLevel: '',
          label: baseTitle,
          description: sanitizeModelDisplayText(description || ''),
          isDefault: false,
          isCodex: true,
        });
        return;
      }
      for (const eff of cleanLevels) {
        const effTitle = fmtEffort(eff);
        list.push({
          id: `codex:${slug}@${eff}`,
          modelId: slug,
          reasoningEffort: eff,
          familyName: baseTitle,
          thinkingLevel: effTitle,
          label: `${baseTitle} (${effTitle})`,
          description: sanitizeModelDisplayText(description || ''),
          isDefault: Boolean(defLevel && eff === String(defLevel).toLowerCase()),
          isCodex: true,
        });
      }
    };

    for (const m of rawModels) {
      if (!m || !m.slug) continue;
      pushModelEntry(
        m.slug,
        m.displayName || m.slug,
        m.description || '',
        m.supportedReasoningLevels,
        m.defaultReasoningLevel,
      );
    }
    const threadSlug = String(th?.codex?.model || th?.resolvedModel || '').trim();
    if (threadSlug && !seenSlugs.has(threadSlug)) {
      pushModelEntry(
        threadSlug,
        formatModelDisplay(threadSlug),
        '',
        ['low', 'medium', 'high', 'xhigh'],
        th?.codex?.reasoningEffort || 'medium',
      );
    }
    return list;
  }

  function getEffectiveCatalogForThread(th = null) {
    const isCodex =
      th &&
      (String(th.engine || '').trim().toLowerCase() === 'codex' ||
        String(th.conversationId || '').startsWith('codex:'));
    if (isCodex) {
      return getCodexComposerCatalog(th);
    }
    return Array.isArray(selectableModels) ? selectableModels : [];
  }

  function getModelByIdFromCatalog(modelKey, threadCtx = null) {
    const raw = String(modelKey || '').trim();
    if (!raw) return null;
    const targetThread =
      threadCtx || (typeof openThreadObj !== 'undefined' ? openThreadObj : null);
    const activeCatalog = getEffectiveCatalogForThread(targetThread);
    const cleanRaw = sanitizeModelDisplayText(raw);
    const low = raw.toLowerCase();
    const cleanLow = cleanRaw.toLowerCase();
    const untiered = low.replace(/-tiered-/g, '-');
    const exact =
      activeCatalog.find(
        (m) =>
          m.id === raw ||
          m.modelId === raw ||
          m.modelEnum === raw ||
          m.label === raw ||
          (cleanRaw && sanitizeModelDisplayText(m.label) === cleanRaw),
      ) ||
      activeCatalog.find(
        (m) =>
          (m.id && m.id.toLowerCase() === low) ||
          (m.modelId && m.modelId.toLowerCase() === low) ||
          (m.modelId && m.modelId.toLowerCase().replace(/-tiered-/g, '-') === untiered) ||
          (m.label &&
            (m.label.toLowerCase() === low ||
              sanitizeModelDisplayText(m.label).toLowerCase() === cleanLow)),
      ) ||
      null;
    if (exact) return exact;
    if (!/^MODEL_PLACEHOLDER_/i.test(raw)) {
      const variantMatches = activeCatalog.filter(
        (m) =>
          isSameModelVariant(cleanRaw, m.modelId || m.id || m.label) ||
          (m.label && isSameModelVariant(cleanRaw, m.label)),
      );
      if (variantMatches.length === 1) return variantMatches[0];
    }
    return null;
  }

  const MODEL_MENU_SUB_WIDTH = 152;
  const MODEL_MENU_SUB_MIN_WIDTH = 132;
  const MODEL_MENU_SUB_GAP = 6;
  const MODEL_MENU_EDGE_PAD = 8;
  const MODEL_MENU_FLYOUT_MIN_VW = 372;

  let modelMenuHoverFamilyKey = '';
  let modelMenuLastFamilies = [];
  let modelMenuCloseTimer = null;
  let modelMenuSwitchTimer = null;

  function formatEffortDisplayLabel(label, thinkingLevel = '') {
    const raw = String(thinkingLevel || label || '').trim();
    if (!raw) return '';
    if (/^x[-_\s]?high$/i.test(raw)) return 'Extra High';
    return raw;
  }

  function clearModelSubmenuTimers() {
    if (modelMenuCloseTimer) {
      clearTimeout(modelMenuCloseTimer);
      modelMenuCloseTimer = null;
    }
    if (modelMenuSwitchTimer) {
      clearTimeout(modelMenuSwitchTimer);
      modelMenuSwitchTimer = null;
    }
  }

  function canUseModelMenuFlyout(
    viewportWidth = typeof window !== 'undefined' && Number.isFinite(window.innerWidth)
      ? window.innerWidth
      : 0,
  ) {
    return Number.isFinite(viewportWidth) && viewportWidth >= MODEL_MENU_FLYOUT_MIN_VW;
  }

  function computeModelSubmenuLayout({
    viewportWidth,
    viewportHeight,
    mainRect,
    rowRect,
    subWidth = MODEL_MENU_SUB_WIDTH,
    subMinWidth = MODEL_MENU_SUB_MIN_WIDTH,
    subHeight = 160,
    gap = MODEL_MENU_SUB_GAP,
    edge = MODEL_MENU_EDGE_PAD,
  } = {}) {
    const vw = Number(viewportWidth) || 0;
    const vh = Number(viewportHeight) || 0;
    if (!canUseModelMenuFlyout(vw) || !mainRect || !Number.isFinite(mainRect.width)) {
      return { mode: 'drilldown', side: 'right', top: 0, maxWidth: subWidth, shiftMainX: 0 };
    }

    const spaceRight = vw - mainRect.right - edge;
    const spaceLeft = mainRect.left - edge;
    const idealNeeded = subWidth + gap;
    const minNeeded = subMinWidth + gap;

    let side = 'right';
    let shiftMainX = 0;
    let avail = spaceRight;

    if (spaceRight >= idealNeeded) {
      side = 'right';
      avail = spaceRight;
    } else if (spaceLeft >= idealNeeded) {
      side = 'left';
      avail = spaceLeft;
    } else if (spaceRight >= minNeeded || spaceLeft >= minNeeded) {
      if (spaceRight >= spaceLeft) {
        side = 'right';
        avail = spaceRight;
      } else {
        side = 'left';
        avail = spaceLeft;
      }
    } else {
      const totalMinNeeded = mainRect.width + gap + subMinWidth + edge * 2;
      if (vw >= totalMinNeeded) {
        const desiredW = Math.min(subWidth, Math.max(subMinWidth, vw - mainRect.width - gap - edge * 2));
        if (spaceRight >= spaceLeft) {
          side = 'right';
          const targetMainLeft = Math.max(edge, vw - edge - desiredW - gap - mainRect.width);
          shiftMainX = Math.round(targetMainLeft - mainRect.left);
          avail = vw - (mainRect.right + shiftMainX) - edge;
        } else {
          side = 'left';
          const targetMainLeft = Math.min(vw - edge - mainRect.width, edge + desiredW + gap);
          shiftMainX = Math.round(targetMainLeft - mainRect.left);
          avail = mainRect.left + shiftMainX - edge;
        }
      } else {
        return { mode: 'drilldown', side: 'right', top: 0, maxWidth: subWidth, shiftMainX: 0 };
      }
    }

    const maxWidth = Math.max(subMinWidth, Math.min(subWidth, Math.floor(avail - gap)));
    const rawRelTop = rowRect ? Math.round(rowRect.top - mainRect.top - 28) : 0;
    let top = rawRelTop;
    if (vh > 0) {
      const absTop = mainRect.top + top;
      const absBottom = absTop + subHeight;
      if (absBottom > vh - edge) {
        top -= absBottom - (vh - edge);
      }
      if (mainRect.top + top < edge) {
        top = Math.round(edge - mainRect.top);
      }
    }
    return { mode: 'flyout', side, top: Math.round(top), maxWidth, shiftMainX };
  }

  function resetModelMenuMainShift() {
    if (elModelMenu && elModelMenu.style) {
      elModelMenu.style.transform = '';
    }
  }

  function syncModelMenuFamilyRowStates() {
    if (!elModelMenu || typeof elModelMenu.querySelectorAll !== 'function') return;
    elModelMenu.querySelectorAll('.pt-model-opt[data-family-key]').forEach((row) => {
      const isOpen = Boolean(modelMenuHoverFamilyKey && row.dataset.familyKey === modelMenuHoverFamilyKey);
      row.classList.toggle('submenu-open', isOpen);
      row.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    });
  }

  function closeModelSubmenu() {
    clearModelSubmenuTimers();
    modelMenuHoverFamilyKey = '';
    resetModelMenuMainShift();
    const subEl = elModelMenu && typeof elModelMenu.querySelector === 'function'
      ? elModelMenu.querySelector('.pt-model-submenu')
      : null;
    if (subEl) {
      subEl.hidden = true;
      subEl.innerHTML = '';
      delete subEl.dataset.familyKey;
      delete subEl.dataset.side;
      if (subEl.style) {
        subEl.style.top = '';
        subEl.style.width = '';
      }
    }
    syncModelMenuFamilyRowStates();
  }

  function scheduleCloseModelSubmenu(delayMs = 160) {
    if (modelMenuSwitchTimer) {
      clearTimeout(modelMenuSwitchTimer);
      modelMenuSwitchTimer = null;
    }
    if (modelMenuCloseTimer) clearTimeout(modelMenuCloseTimer);
    modelMenuCloseTimer = setTimeout(() => {
      modelMenuCloseTimer = null;
      closeModelSubmenu();
    }, delayMs);
  }

  function renderModelStateBadgeHtml(isPending, isCurrent, t) {
    if (isPending && t.modelMenuNextBadge) {
      return `<span class="pt-model-state-badge is-next">${esc(t.modelMenuNextBadge)}</span>`;
    }
    if (isCurrent && t.modelMenuCurrentBadge) {
      return `<span class="pt-model-state-badge is-current">${esc(t.modelMenuCurrentBadge)}</span>`;
    }
    return '';
  }

  function renderModelSubmenuMarkup(fam, t) {
    const effortTitle = t.modelEffortTitle || 'Thinking Effort';
    const itemsHtml = (fam.tiers || [])
      .map((tier) => {
        const tierDisplay = formatEffortDisplayLabel(tier.label);
        const quotaPct =
          tier.quotaInfo && typeof tier.quotaInfo.remainingFraction === 'number'
            ? Math.max(0, Math.min(100, Math.round(tier.quotaInfo.remainingFraction * 100)))
            : null;
        const tipParts = [
          tier.rawLabel,
          tier.tagDescription || tier.description || '',
          quotaPct !== null ? `${quotaPct}%` : '',
        ].filter(Boolean);
        const badgeHtml = renderModelStateBadgeHtml(tier.isPending, tier.isCurrent, t);
        const chkHtml = tier.active
          ? `<span class="pt-model-chk" aria-hidden="true">${ICONS.check}</span>`
          : '';
        const trailHtml =
          badgeHtml || chkHtml ? `<span class="pt-model-trail">${badgeHtml}${chkHtml}</span>` : '';
        const optCls = `pt-model-opt pt-model-sub-opt${tier.active ? ' active' : ''}${tier.isPending ? ' pending' : ''}${tier.isCurrent ? ' is-current' : ''}`;
        return `<button type="button" class="${optCls}" role="option" aria-selected="${tier.active ? 'true' : 'false'}" data-model-key="${esc(tier.value)}" title="${esc(tipParts.join(' — '))}"><span class="pt-model-main"><span class="pt-model-name">${esc(tierDisplay)}</span></span>${trailHtml}</button>`;
      })
      .join('');
    return `
      <div class="pt-model-submenu-hdr">
        <span class="pt-model-submenu-title">${esc(effortTitle)}</span>
      </div>
      <div class="pt-model-submenu-list">${itemsHtml}</div>
    `;
  }

  function positionModelSubmenu(subEl, anchorRow) {
    if (!subEl || !elModelMenu) return { mode: 'drilldown' };
    resetModelMenuMainShift();
    const cardEl =
      typeof elModelMenu.querySelector === 'function'
        ? elModelMenu.querySelector('.pt-model-menu-card')
        : null;
    const vw =
      typeof window !== 'undefined' && Number.isFinite(window.innerWidth)
        ? window.innerWidth
        : 0;
    const vh =
      typeof window !== 'undefined' && Number.isFinite(window.innerHeight)
        ? window.innerHeight
        : 0;
    const mainRect =
      cardEl && typeof cardEl.getBoundingClientRect === 'function'
        ? cardEl.getBoundingClientRect()
        : typeof elModelMenu.getBoundingClientRect === 'function'
          ? elModelMenu.getBoundingClientRect()
          : null;
    if (!mainRect || !mainRect.width) {
      return { mode: canUseModelMenuFlyout(vw) ? 'flyout' : 'drilldown', side: 'right', top: 0, maxWidth: MODEL_MENU_SUB_WIDTH, shiftMainX: 0 };
    }
    const rowRect =
      anchorRow && typeof anchorRow.getBoundingClientRect === 'function'
        ? anchorRow.getBoundingClientRect()
        : null;
    const measuredSubH =
      typeof subEl.getBoundingClientRect === 'function'
        ? Math.max(subEl.getBoundingClientRect().height || 0, 120)
        : 160;
    const layout = computeModelSubmenuLayout({
      viewportWidth: vw,
      viewportHeight: vh,
      mainRect,
      rowRect,
      subHeight: measuredSubH,
    });
    if (layout.mode !== 'flyout') {
      return layout;
    }
    if (layout.shiftMainX && elModelMenu.style) {
      elModelMenu.style.transform = `translateX(${layout.shiftMainX}px)`;
    }
    subEl.dataset.side = layout.side;
    if (subEl.style) {
      subEl.style.top = `${layout.top}px`;
      subEl.style.width = `${layout.maxWidth}px`;
    }
    return layout;
  }

  function openModelSubmenu(famKey, anchorRow = null, { focusFirst = false } = {}) {
    if (!elModelMenu || !modelMenuOpen || modelMenuFamilyKey) return false;
    clearModelSubmenuTimers();
    const fam = modelMenuLastFamilies.find((f) => f.key === famKey && f.hasTiers) || null;
    if (!fam) {
      closeModelSubmenu();
      return false;
    }
    const subEl =
      typeof elModelMenu.querySelector === 'function'
        ? elModelMenu.querySelector('.pt-model-submenu')
        : null;
    if (!subEl) return false;

    const row =
      anchorRow ||
      (typeof elModelMenu.querySelectorAll === 'function'
        ? [...elModelMenu.querySelectorAll('.pt-model-opt[data-family-key]')].find(
            (el) => el.dataset.familyKey === famKey,
          )
        : null);

    const t = L();
    subEl.innerHTML = renderModelSubmenuMarkup(fam, t);
    subEl.dataset.familyKey = famKey;
    subEl.hidden = false;

    const layout = positionModelSubmenu(subEl, row);
    if (layout.mode !== 'flyout') {
      subEl.hidden = true;
      subEl.innerHTML = '';
      delete subEl.dataset.familyKey;
      modelMenuHoverFamilyKey = '';
      syncModelMenuFamilyRowStates();
      return false;
    }

    modelMenuHoverFamilyKey = famKey;
    syncModelMenuFamilyRowStates();

    if (focusFirst && typeof subEl.querySelector === 'function') {
      const target =
        subEl.querySelector('.pt-model-sub-opt.active') ||
        subEl.querySelector('.pt-model-sub-opt');
      if (target && typeof target.focus === 'function') target.focus();
    }
    return true;
  }

  function repositionModelSubmenu() {
    if (!modelMenuOpen || !modelMenuHoverFamilyKey || modelMenuFamilyKey || !elModelMenu) return;
    const subEl =
      typeof elModelMenu.querySelector === 'function'
        ? elModelMenu.querySelector('.pt-model-submenu')
        : null;
    if (!subEl || subEl.hidden) return;
    const row =
      typeof elModelMenu.querySelectorAll === 'function'
        ? [...elModelMenu.querySelectorAll('.pt-model-opt[data-family-key]')].find(
            (el) => el.dataset.familyKey === modelMenuHoverFamilyKey,
          )
        : null;
    const layout = positionModelSubmenu(subEl, row);
    if (layout.mode !== 'flyout') {
      const fallbackKey = modelMenuHoverFamilyKey;
      closeModelSubmenu();
      modelMenuFamilyKey = fallbackKey;
      renderModelMenu();
    }
  }

  function closeModelMenu({ restoreHeader = true } = {}) {
    if (!modelMenuOpen) return;
    clearModelSubmenuTimers();
    modelMenuOpen = false;
    modelMenuFamilyKey = '';
    modelMenuHoverFamilyKey = '';
    resetModelMenuMainShift();
    if (elModelMenu) {
      elModelMenu.hidden = true;
      delete elModelMenu.dataset.renderKey;
      delete elModelMenu.dataset.menuMode;
    }
    if (restoreHeader && openThreadObj) renderThreadHeader(openThreadObj);
  }

  function renderModelTagHtml(tagTitle, isDefault, defaultBadgeText) {
    if (tagTitle) {
      const warnTag = /leaving|notice|deprecat/i.test(tagTitle);
      return `<span class="pt-model-tag${warnTag ? ' warn' : ''}">${esc(tagTitle)}</span>`;
    }
    if (isDefault) {
      return `<span class="pt-model-tag">${esc(defaultBadgeText)}</span>`;
    }
    return '';
  }

  function renderLowQuotaHtml(quotaInfo) {
    if (quotaInfo && typeof quotaInfo.remainingFraction === 'number') {
      const pct = Math.max(0, Math.min(100, Math.round(quotaInfo.remainingFraction * 100)));
      if (pct <= 20) {
        return `<span class="pt-model-quota low">${pct}%</span>`;
      }
    }
    return '';
  }

  function renderModelMenu() {
    if (!elModelMenu || !modelMenuOpen || !openThreadObj) return;
    const t = L();
    const effortTitle = t.modelEffortTitle || 'Thinking Effort';
    const th = openThreadObj;
    const isRunning = !th.archived && th.runState === 'RUN_STATE_RUNNING';
    let pending = pendingModelByThread.get(th.threadId) || null;
    if (pending && (th.archived || matchesLiveThreadModel(pending, th))) {
      pendingModelByThread.delete(th.threadId);
      pending = null;
    }
    const hasPending = Boolean(pending);
    const isCodex =
      String(th.engine || '').trim().toLowerCase() === 'codex' ||
      String(th.conversationId || '').startsWith('codex:');
    const activeCatalog =
      typeof getEffectiveCatalogForThread === 'function'
        ? getEffectiveCatalogForThread(th)
        : selectableModels;
    const liveKey =
      (isCodex
        ? `${th.codex?.model || th.resolvedModel || ''}@${th.codex?.reasoningEffort || ''}`
        : '') ||
      th.modelEnum ||
      th.resolvedModel ||
      th.modelDisplayName ||
      th.model ||
      '';
    const pendingKey = pending ? pending.modelEnum || pending.id || pending.label || '' : '';
    const families =
      activeCatalog.length > 0
        ? buildComposerModelMenuData(
            activeCatalog,
            (tier) => {
              const catModel = getModelByIdFromCatalog(tier.value, th);
              return catModel ? isModelActiveForThread(catModel, th) : false;
            },
            {
              defaultTierLabel: t.settingsTierDefault,
              standardTierLabel: t.settingsTierStandard,
              hasPending,
              liveMatch: hasPending
                ? (tier) => {
                    const catModel = getModelByIdFromCatalog(tier.value, th);
                    return catModel ? matchesLiveThreadModel(catModel, th) : false;
                  }
                : null,
            },
          )
        : [];
    modelMenuLastFamilies = families;

    const menuLoading = isCodex
      ? typeof codexProbeLoading !== 'undefined' && codexProbeLoading
      : selectableModelsLoading;
    const activeFamily = modelMenuFamilyKey
      ? families.find((f) => f.key === modelMenuFamilyKey && f.hasTiers) || null
      : null;
    if (modelMenuFamilyKey && !activeFamily && !menuLoading) {
      modelMenuFamilyKey = '';
    }
    if (
      modelMenuHoverFamilyKey &&
      !families.some((f) => f.key === modelMenuHoverFamilyKey && f.hasTiers) &&
      !menuLoading
    ) {
      modelMenuHoverFamilyKey = '';
    }

    const renderKey = [
      curLocale,
      th.threadId,
      isCodex ? 'codex' : 'agy',
      isRunning ? 'run' : 'idle',
      liveKey,
      pendingKey,
      activeFamily ? activeFamily.key : '',
      menuLoading ? 'loading' : 'ready',
      activeCatalog.map((m) => `${m.id}:${m.quotaInfo?.remainingFraction ?? ''}`).join(','),
    ].join('|');

    if (elModelMenu.dataset.renderKey === renderKey && !elModelMenu.hidden) {
      return;
    }
    const prevMode = elModelMenu.dataset.menuMode || '';
    const nextMode = activeFamily ? `level2:${activeFamily.key}` : 'level1';
    const prevList =
      typeof elModelMenu.querySelector === 'function'
        ? elModelMenu.querySelector('.pt-model-menu-list')
        : null;
    const prevScroll = prevList && prevMode === nextMode ? prevList.scrollTop : 0;

    let hdrCls = 'pt-model-menu-hdr';
    let hdrInnerHtml = '';
    let bodyHtml = '';
    const menuHintHtml = isRunning
      ? `<span class="pt-model-menu-hint running">${esc(t.modelRunningHint)}</span>`
      : t.modelNextMsgHint
        ? `<span class="pt-model-menu-hint">${esc(t.modelNextMsgHint)}</span>`
        : '';

    if (menuLoading && activeCatalog.length === 0) {
      hdrInnerHtml = `
        <span class="pt-model-menu-title">${esc(t.modelMenuTitle)}</span>
        ${menuHintHtml}
      `;
      bodyHtml = `<div class="pt-model-menu-empty">${esc(t.modelLoading)}</div>`;
    } else if (!activeCatalog.length) {
      hdrInnerHtml = `
        <span class="pt-model-menu-title">${esc(t.modelMenuTitle)}</span>
        ${menuHintHtml}
      `;
      bodyHtml = `<div class="pt-model-menu-empty">${esc(t.modelEmpty)}</div>`;
    } else if (activeFamily) {
      hdrCls = 'pt-model-menu-hdr pt-model-menu-hdr-drill';
      const famTagHtml = activeFamily.tagTitle
        ? `<span class="pt-model-tag${/leaving|notice|deprecat/i.test(activeFamily.tagTitle) ? ' warn' : ''}">${esc(activeFamily.tagTitle)}</span>`
        : '';
      hdrInnerHtml = `
        <div class="pt-model-menu-nav">
          <button type="button" class="pt-model-back" title="${esc(t.modelBack)}">${ICONS.chevronLeft}<span>${esc(t.modelBack)}</span></button>
          <span class="pt-model-menu-family" title="${esc(activeFamily.label)}">${esc(activeFamily.label)}</span>
          ${famTagHtml}
        </div>
        <span class="pt-model-menu-sublabel">${esc(effortTitle)}</span>
        ${menuHintHtml}
      `;
      bodyHtml = `<div class="pt-model-menu-list">${activeFamily.tiers
        .map((tier) => {
          const tierDisplay = formatEffortDisplayLabel(tier.label);
          const tagHtml = renderModelTagHtml(tier.tagTitle, tier.isDefault, t.modelDefaultBadge);
          const lowQuotaHtml = renderLowQuotaHtml(tier.quotaInfo);
          const badgeHtml = renderModelStateBadgeHtml(tier.isPending, tier.isCurrent, t);
          const tipParts = [tier.rawLabel, tier.tagDescription || tier.description || ''].filter(Boolean);
          const trailHtml =
            badgeHtml || lowQuotaHtml || tier.active
              ? `<span class="pt-model-trail">${badgeHtml}${lowQuotaHtml}${tier.active ? `<span class="pt-model-chk" aria-hidden="true">${ICONS.check}</span>` : ''}</span>`
              : '';
          const optCls = `pt-model-opt${tier.active ? ' active' : ''}${tier.isPending ? ' pending' : ''}${tier.isCurrent ? ' is-current' : ''}`;
          return `<button type="button" class="${optCls}" role="option" aria-selected="${tier.active ? 'true' : 'false'}" data-model-key="${esc(tier.value)}" title="${esc(tipParts.join(' — '))}"><span class="pt-model-main"><span class="pt-model-name">${esc(tierDisplay)}</span>${tagHtml}</span>${trailHtml}</button>`;
        })
        .join('')}</div>`;
    } else {
      hdrInnerHtml = `
        <span class="pt-model-menu-title">${esc(t.modelMenuTitle)}</span>
        ${menuHintHtml}
      `;
      bodyHtml = `<div class="pt-model-menu-list">${families
        .map((fam) => {
          const tagHtml = renderModelTagHtml(
            fam.tagTitle,
            !fam.hasTiers && fam.hasDefaultBadge,
            t.modelDefaultBadge,
          );
          const lowQuotaHtml = renderLowQuotaHtml(fam.quotaInfo);
          const quotaPct =
            fam.quotaInfo && typeof fam.quotaInfo.remainingFraction === 'number'
              ? Math.max(0, Math.min(100, Math.round(fam.quotaInfo.remainingFraction * 100)))
              : null;
          const famTip = quotaPct !== null ? `${fam.title} (${quotaPct}%)` : fam.title;
          if (fam.hasTiers) {
            const effortDisplay = formatEffortDisplayLabel(fam.activeEffortLabel);
            const effortHtml = effortDisplay
              ? `<span class="pt-model-effort">${esc(effortDisplay)}</span>`
              : '';
            const badgeHtml = renderModelStateBadgeHtml(
              fam.isPending,
              !fam.isPending && fam.hasCurrent,
              t,
            );
            const isSubOpen = Boolean(modelMenuHoverFamilyKey && modelMenuHoverFamilyKey === fam.key);
            const optCls = `pt-model-opt${fam.active ? ' active' : ''}${fam.isPending ? ' pending' : !fam.isPending && fam.hasCurrent ? ' is-current' : ''}${isSubOpen ? ' submenu-open' : ''}`;
            return `<button type="button" class="${optCls}" role="option" aria-selected="${fam.active ? 'true' : 'false'}" aria-haspopup="menu" aria-expanded="${isSubOpen ? 'true' : 'false'}" data-family-key="${esc(fam.key)}" title="${esc(famTip)}"><span class="pt-model-main"><span class="pt-model-name">${esc(fam.label)}</span>${effortHtml}${tagHtml}</span><span class="pt-model-trail">${badgeHtml}${lowQuotaHtml}${fam.active ? `<span class="pt-model-chk" aria-hidden="true">${ICONS.check}</span>` : ''}<span class="pt-model-chev" aria-hidden="true">${ICONS.chevronRight}</span></span></button>`;
          }
          const badgeHtml = renderModelStateBadgeHtml(fam.isPending, fam.hasCurrent, t);
          const trailHtml =
            badgeHtml || lowQuotaHtml || fam.active
              ? `<span class="pt-model-trail">${badgeHtml}${lowQuotaHtml}${fam.active ? `<span class="pt-model-chk" aria-hidden="true">${ICONS.check}</span>` : ''}</span>`
              : '';
          const optCls = `pt-model-opt${fam.active ? ' active' : ''}${fam.isPending ? ' pending' : fam.hasCurrent ? ' is-current' : ''}`;
          return `<button type="button" class="${optCls}" role="option" aria-selected="${fam.active ? 'true' : 'false'}" data-model-key="${esc(fam.singleModelKey)}" title="${esc(famTip)}"><span class="pt-model-main"><span class="pt-model-name">${esc(fam.label)}</span>${tagHtml}</span>${trailHtml}</button>`;
        })
        .join('')}</div>`;
    }

    elModelMenu.innerHTML = `
      <div class="pt-model-menu-card">
        <div class="${hdrCls}">
          ${hdrInnerHtml}
        </div>
        ${bodyHtml}
      </div>
      <div class="pt-model-submenu" role="listbox" aria-label="${esc(effortTitle)}" hidden></div>
    `;
    elModelMenu.dataset.renderKey = renderKey;
    elModelMenu.dataset.menuMode = nextMode;
    elModelMenu.hidden = false;

    const nextList =
      typeof elModelMenu.querySelector === 'function'
        ? elModelMenu.querySelector('.pt-model-menu-list')
        : null;
    if (nextList) {
      if (prevScroll > 0) nextList.scrollTop = prevScroll;
      if (typeof nextList.addEventListener === 'function') {
        nextList.addEventListener('scroll', () => {
          if (modelMenuHoverFamilyKey && !modelMenuFamilyKey) {
            repositionModelSubmenu();
          }
        });
      }
    }

    if (!activeFamily && modelMenuHoverFamilyKey && canUseModelMenuFlyout()) {
      openModelSubmenu(modelMenuHoverFamilyKey);
    } else if (activeFamily) {
      modelMenuHoverFamilyKey = '';
      resetModelMenuMainShift();
    }
  }

  function openModelMenu() {
    if (typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId) return;
    if (!openThreadObj || openThreadObj.archived) return;
    if (typeof closeSlashMenu === 'function') closeSlashMenu();
    clearModelSubmenuTimers();
    modelMenuOpen = true;
    modelMenuFamilyKey = '';
    modelMenuHoverFamilyKey = '';
    resetModelMenuMainShift();
    renderThreadHeader(openThreadObj);
    renderModelMenu();
    if (typeof isCodexThread === 'function' && isCodexThread(openThreadObj)) {
      if (typeof loadCodexProbe === 'function' && (!lastCodexProbe || !lastCodexProbe.models?.length)) {
        loadCodexProbe(false);
      }
    } else if (!selectableModels.length || Date.now() - selectableModelsLoadedAt > 30_000) {
      loadSelectableModels(!selectableModels.length);
    }
    const activeOpt =
      elModelMenu?.querySelector('.pt-model-opt.active') ||
      elModelMenu?.querySelector('.pt-model-opt');
    if (activeOpt && typeof activeOpt.scrollIntoView === 'function') {
      activeOpt.scrollIntoView({ block: 'nearest' });
    }
  }

  function toggleModelMenu() {
    if (modelMenuOpen) closeModelMenu();
    else openModelMenu();
  }

  function selectThreadModel(modelItem) {
    if (!openThreadId || !openThreadObj || openThreadObj.archived || !modelItem) return;
    const tid = openThreadObj?.threadId || openThreadId;
    if (matchesLiveThreadModel(modelItem, openThreadObj)) {
      pendingModelByThread.delete(tid);
    } else {
      pendingModelByThread.set(tid, modelItem);
    }
    if (openThreadId !== tid) pendingModelByThread.delete(openThreadId);
    closeModelMenu({ restoreHeader: false });
    renderThreadHeader(openThreadObj);
    elChatInput?.focus?.();
  }

  function resetThreadPendingModel({ focusInput = true } = {}) {
    if (!openThreadId || !openThreadObj) return false;
    const tid = openThreadObj?.threadId || openThreadId;
    const deletedCanonical = pendingModelByThread.delete(tid);
    const deletedOpen = openThreadId !== tid ? pendingModelByThread.delete(openThreadId) : false;
    const hadPending = deletedCanonical || deletedOpen;
    if (modelMenuOpen && typeof closeModelMenu === 'function') {
      closeModelMenu({ restoreHeader: false });
    }
    renderThreadHeader(openThreadObj);
    if (focusInput) {
      elChatInput?.focus?.();
    }
    return hadPending;
  }

  function renderThreadHeader(th) {
    const t = L();
    if (typeof applyExternalReadOnlyUiState === 'function') {
      applyExternalReadOnlyUiState(false);
    }
    openThreadObj = th;
    const chatTidEl = document.getElementById('chat-tid');
    const rawLocalId = String(th.localId || th.displayId || '').trim();
    const displayId = /^thr-\d+$/i.test(rawLocalId)
      ? rawLocalId.toLowerCase()
      : th.threadId && !/^pt-[a-f0-9]+-/i.test(String(th.threadId))
        ? String(th.threadId)
        : Number(th.projectSeq) > 0
          ? `thr-${String(Number(th.projectSeq)).padStart(3, '0')}`
          : rawLocalId || String(th.threadId || '');
    chatTidEl.textContent = displayId || '';
    chatTidEl.title = displayId || '';
    if (chatTidEl.dataset) chatTidEl.dataset.threadId = th.threadId || '';
    const titleEl = document.getElementById('chat-title-text');
    titleEl.textContent = th.title || '';
    titleEl.title = displayId ? `[${displayId}] ${th.title || ''}` : th.title || '';
    const codexHdrFlag = typeof isCodexThread === 'function' && isCodexThread(th);
    const hdrEngineBadge = document.getElementById('chat-engine-badge');
    if (hdrEngineBadge) {
      hdrEngineBadge.hidden = !codexHdrFlag;
      hdrEngineBadge.textContent = t.codexBadgeLabel;
      hdrEngineBadge.title = t.fEngineCodex;
    }
    const hdrSandboxBadge = document.getElementById('chat-sandbox-badge');
    if (hdrSandboxBadge) {
      if (codexHdrFlag) {
        const sandboxMode = String(
          th.codex?.sandboxMode ||
            (th.threadType === 'readonly' || th.threadType === 'review' || !th.worktreePath
              ? 'read-only'
              : 'workspace-write'),
        ).trim();
        hdrSandboxBadge.hidden = false;
        hdrSandboxBadge.textContent = sandboxMode;
        hdrSandboxBadge.className = `o2-sandbox-badge${sandboxMode === 'danger-full-access' ? ' is-danger' : ''}`;
        hdrSandboxBadge.title =
          typeof t.codexSandboxTitle === 'function'
            ? t.codexSandboxTitle(sandboxMode)
            : sandboxMode;
      } else {
        hdrSandboxBadge.hidden = true;
        hdrSandboxBadge.textContent = '';
      }
    }
    const hdrCopyResumeBtn = document.getElementById('btn-copy-codex-resume');
    if (hdrCopyResumeBtn) {
      if (codexHdrFlag) {
        const rawSid = String(th.codex?.sessionId || '').trim();
        const sid =
          (typeof SAFE_CODEX_SESSION_ID_RE !== 'undefined'
            ? SAFE_CODEX_SESSION_ID_RE
            : /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/
          ).test(rawSid)
            ? rawSid
            : '';
        hdrCopyResumeBtn.hidden = false;
        hdrCopyResumeBtn.disabled = !sid;
        if (hdrCopyResumeBtn.dataset) hdrCopyResumeBtn.dataset.sessionId = sid;
        hdrCopyResumeBtn.title =
          typeof t.codexResumeBtnTip === 'function'
            ? t.codexResumeBtnTip(sid)
            : sid
              ? `codex resume ${sid}`
              : '';
        hdrCopyResumeBtn.innerHTML = `${ICONS.copy}<span>${esc(t.codexResumeBtn || 'Copy resume')}</span>`;
      } else {
        hdrCopyResumeBtn.hidden = true;
        if (hdrCopyResumeBtn.dataset) hdrCopyResumeBtn.dataset.sessionId = '';
      }
    }
    const hdrPopoutBtn = document.getElementById('btn-popout-cur');
    if (hdrPopoutBtn) {
      hdrPopoutBtn.hidden = !(
        typeof canOpenThreadInMain === 'function'
          ? canOpenThreadInMain(th)
          : Boolean(th?.conversationId) && !codexHdrFlag
      );
    }

    const isRunning =
      !th.archived && (th.runState === 'RUN_STATE_RUNNING' || Boolean(th.hasPendingBgTask));
    const isError =
      !th.archived &&
      !isRunning &&
      (th.waitingReason === 'error' || (Boolean(th.codex?.abnormalExit) && !th.canceledAt));
    const isWaiting = !th.archived && th.bucket === 'waiting';
    document.getElementById('chat-status-dot').className = `sdot ${
      th.archived ? '' : isRunning ? 'run' : isError ? 'err' : isWaiting ? 'warn' : 'ok'
    }`;

    const archBtn = document.getElementById('btn-archive-cur');
    archBtn.hidden = Boolean(th.archived);
    const cleanWtCurBtn = document.getElementById('btn-clean-wt-cur');
    if (cleanWtCurBtn) {
      cleanWtCurBtn.hidden = !(th.archived && th.worktreePath);
      cleanWtCurBtn.textContent = t.actCleanWt;
      cleanWtCurBtn.title = t.actCleanWtTip;
    }
    updateCoordinatorControls();

    const compMeta = document.getElementById('composer-meta');
    const rawHdrModelRef = th.modelDisplayName || th.resolvedModel || th.model;
    const liveModelLabel =
      (!th.modelDisplayName &&
      typeof resolveSettingsModelDisplay === 'function' &&
      /^MODEL_PLACEHOLDER_/i.test(String(rawHdrModelRef || '').trim())
        ? resolveSettingsModelDisplay(th.modelEnum || rawHdrModelRef)
        : '') || formatModelDisplay(th.modelDisplayName || th.resolvedModel || th.model);
    let pendingModel = th.threadId ? pendingModelByThread.get(th.threadId) || null : null;
    if (
      pendingModel &&
      (th.archived ||
        (typeof matchesLiveThreadModel === 'function' && matchesLiveThreadModel(pendingModel, th)))
    ) {
      pendingModelByThread.delete(th.threadId);
      pendingModel = null;
    }
    if (th.archived && modelMenuOpen && typeof closeModelMenu === 'function') {
      closeModelMenu({ restoreHeader: false });
    }
    const modelLabel = pendingModel
      ? sanitizeModelDisplayText(pendingModel.label || '') || formatModelDisplay(pendingModel)
      : liveModelLabel;
    const switchHint = pendingModel ? t.modelPendingTip : t.modelSwitchTip;
    const modelTitle = th.archived ? modelLabel : `${modelLabel} — ${switchHint}`;
    const roleLabel =
      th.threadType === 'review'
        ? t.roleReview
        : th.worktreePath || th.branch
          ? t.roleWorker
          : t.roleReadOnly;
    const stepsHtml =
      th.toolStepCount > 0
        ? `<span class="comp-steps-pill">◌ ${esc(t.stepsUnit(th.toolStepCount))}</span>`
        : '';
    const wtBtn = th.worktreePath
      ? `<button type="button" id="btn-comp-wt" class="ghost" title="${esc(th.worktreePath)}" aria-label="${esc(t.actFolder)}">${ICONS.folder} <span>${esc(t.actFolder)}</span></button>`
      : '';
    const modelBtnCls = `comp-model-pill${pendingModel ? ' pending' : ''}${modelMenuOpen ? ' open' : ''}`;
    const pendingTagHtml =
      pendingModel && t.modelPendingPillTag
        ? `<span class="comp-model-next-tag">${esc(t.modelPendingPillTag)}</span>`
        : '';
    const modelBtnHtml = `<button type="button" id="btn-comp-model" class="${modelBtnCls}" title="${esc(modelTitle)}" aria-haspopup="listbox" aria-expanded="${modelMenuOpen ? 'true' : 'false'}"${th.archived ? ' disabled' : ''}><span class="comp-model-lbl">${esc(modelLabel)}</span>${pendingTagHtml}<span class="comp-model-chev" aria-hidden="true">${ICONS.chevronDown}</span></button>`;

    const canSlash = typeof supportsSlashCommands === 'function' && supportsSlashCommands();
    const isSlashOpen = typeof slashMenuOpen !== 'undefined' && Boolean(slashMenuOpen);
    const slashBtnHtml =
      canSlash && !th.archived
        ? `<button type="button" id="btn-comp-slash" class="comp-slash-btn${isSlashOpen ? ' open' : ''}" title="${esc(t.slashBtnTip)}" aria-label="${esc(t.slashBtnTip)}" aria-haspopup="listbox" aria-expanded="${isSlashOpen ? 'true' : 'false'}">/</button>`
        : `<span class="comp-plus-ico" aria-hidden="true">${ICONS.plus}</span>`;

    const nextMetaHtml = `${slashBtnHtml}<span class="comp-role-lbl">${esc(roleLabel)}</span>${modelBtnHtml}${stepsHtml}${wtBtn}`;
    if (compMeta && compMeta.dataset.renderedHtml !== nextMetaHtml) {
      compMeta.innerHTML = nextMetaHtml;
      compMeta.dataset.renderedHtml = nextMetaHtml;
    }

    const bannerEl = document.getElementById('composer-model-banner');
    if (bannerEl) {
      if (pendingModel && !th.archived) {
        const fullText =
          typeof t.modelPendingBannerFull === 'function'
            ? t.modelPendingBannerFull(liveModelLabel, modelLabel)
            : `${liveModelLabel} -> ${modelLabel}`;
        const compactText =
          typeof t.modelPendingBannerCompact === 'function'
            ? t.modelPendingBannerCompact(modelLabel)
            : `-> ${modelLabel}`;
        const resetLabel = t.modelResetBtn || 'Revert';
        const resetAria =
          typeof t.modelResetAria === 'function' ? t.modelResetAria(liveModelLabel) : resetLabel;
        const bannerKey = [
          curLocale,
          th.threadId || '',
          liveModelLabel,
          modelLabel,
          fullText,
          compactText,
          resetLabel,
        ].join('|');
        if (bannerEl.dataset?.renderedKey !== bannerKey || bannerEl.hidden) {
          const liveTok = '\u0001';
          const nextTok = '\u0002';
          const templatedFull =
            typeof t.modelPendingBannerFull === 'function'
              ? t.modelPendingBannerFull(liveTok, nextTok)
              : `${liveTok} -> ${nextTok}`;
          const fullHtml = esc(templatedFull)
            .replace(liveTok, () => `<span class="comp-model-banner-live">${esc(liveModelLabel)}</span>`)
            .replace(nextTok, () => `<strong class="comp-model-banner-next">${esc(modelLabel)}</strong>`);
          const templatedCompact =
            typeof t.modelPendingBannerCompact === 'function'
              ? t.modelPendingBannerCompact(nextTok)
              : `-> ${nextTok}`;
          const compactHtml = esc(templatedCompact).replace(
            nextTok,
            () => `<strong class="comp-model-banner-next">${esc(modelLabel)}</strong>`,
          );
          bannerEl.innerHTML = `<span class="comp-model-banner-text" title="${esc(fullText)}"><span class="comp-model-banner-full">${fullHtml}</span><span class="comp-model-banner-compact">${compactHtml}</span></span><button type="button" id="btn-comp-model-reset" class="comp-model-reset-btn" title="${esc(resetAria)}" aria-label="${esc(resetAria)}">${esc(resetLabel)}</button>`;
          bannerEl.hidden = false;
          if (bannerEl.dataset) bannerEl.dataset.renderedKey = bannerKey;
        }
      } else if ((bannerEl.dataset?.renderedKey || '') !== '' || !bannerEl.hidden) {
        bannerEl.hidden = true;
        bannerEl.innerHTML = '';
        if (bannerEl.dataset) bannerEl.dataset.renderedKey = '';
      }
    }

    if (modelMenuOpen) {
      renderModelMenu();
    }

    // Active running trace renders inline at the bottom of #chat-stream matching Native Chat
    elLiveBar.hidden = true;
    syncSendButtonState();
  }

  function addExpandedUserMsgId(uid) {
    const id = String(uid || '').trim();
    if (!id || typeof expandedUserMsgIds === 'undefined') return;
    if (expandedUserMsgIds.has(id)) {
      expandedUserMsgIds.delete(id);
    }
    expandedUserMsgIds.add(id);
    const maxCap = typeof EXPANDED_USER_MSG_MAX === 'number' ? EXPANDED_USER_MSG_MAX : 200;
    while (expandedUserMsgIds.size > maxCap) {
      const oldest = expandedUserMsgIds.values().next().value;
      expandedUserMsgIds.delete(oldest);
    }
  }

  function bindSubDetailsToggleEvents(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return;
    if (
      container.dataset?.streamToggleDelegated === '1' ||
      container.closest?.('[data-stream-toggle-delegated="1"]')
    ) {
      return;
    }
    container.querySelectorAll('details[data-det-id]').forEach((det) => {
      det.addEventListener('toggle', () => {
        const id = det.dataset.detId;
        if (!id) return;
        if (det.open) openSubDetailIds.add(id);
        else openSubDetailIds.delete(id);
      });
    });
  }

  function hydrateTraceBox(det) {
    const traceId = det?.dataset?.traceId;
    if (!traceId) return;
    const bodyEl =
      typeof det.querySelector === 'function' ? det.querySelector('.trace-body') : null;
    if (!bodyEl || bodyEl.dataset?.traceHydrated === '1') return;
    const traceItem = (lastRenderedItems || []).find(
      (x) => x && x.kind === 'trace' && x.id === traceId,
    );
    if (!traceItem) return;
    bodyEl.innerHTML = renderTraceEntriesHtml(traceItem);
    if (bodyEl.dataset) bodyEl.dataset.traceHydrated = '1';
    bindStreamInteractiveElements(bodyEl);
    bindSubDetailsToggleEvents(bodyEl);
  }

  function renderThreadItems(items, scrollForceBottom = false, opts = {}) {
    lastRenderedItems = items;
    const t = L();
    const loc = typeof curLocale !== 'undefined' ? curLocale : 'en';
    const preserveScrollFromBottom = Boolean(opts && opts.preserveScrollFromBottom);
    const wasNearBottom =
      !preserveScrollFromBottom &&
      (scrollForceBottom ||
        elChatStream.scrollHeight - elChatStream.scrollTop - elChatStream.clientHeight < 76);
    const prevScrollTop = elChatStream.scrollTop;
    const pageSize = typeof THREAD_HISTORY_PAGE_SIZE === 'number' ? THREAD_HISTORY_PAGE_SIZE : 40;

    if (!items || !items.length) {
      elChatStream.innerHTML = `<div class="empty">${esc(t.emptyChat)}</div>`;
      return;
    }

    const isThreadRunning = Boolean(
      openThreadObj &&
        !openThreadObj.archived &&
        (openThreadObj.runState === 'RUN_STATE_RUNNING' || Boolean(openThreadObj.hasPendingBgTask)),
    );

    const visibleLimit =
      typeof threadVisibleCount === 'number' && threadVisibleCount > 0
        ? threadVisibleCount
        : pageSize;
    const startIdx = Math.max(0, items.length - visibleLimit);
    const visibleItems = startIdx > 0 ? items.slice(startIdx) : items;

    const itemSpecs = [];
    if (startIdx > 0) {
      const loadLabel =
        typeof t.loadEarlierMessages === 'function'
          ? t.loadEarlierMessages(startIdx, Math.min(pageSize, startIdx))
          : `Load earlier (${Math.min(pageSize, startIdx)})`;
      itemSpecs.push({
        key: '__load_earlier__',
        sig: `${loc}|${startIdx}|${Math.min(pageSize, startIdx)}`,
        renderHtml: () =>
          `<div class="history-load-more-wrap"><button type="button" id="btn-load-earlier" class="btn-load-earlier" data-action="load-earlier">${esc(loadLabel)}</button></div>`,
      });
    }

    for (let vIdx = 0; vIdx < visibleItems.length; vIdx += 1) {
      const it = visibleItems[vIdx];
      if (!it || typeof it !== 'object') continue;
      const idx = startIdx + vIdx;
      const rawKeyId = it.id !== undefined && it.id !== null && it.id !== '' ? String(it.id) : String(idx);

      if (it.kind === 'task_brief') {
        const rawTask = it.taskText || '';
        const ctxText = it.contextText || '';
        itemSpecs.push({
          key: `brief:${rawKeyId}`,
          sig: `${loc}|${rawTask}|${ctxText}`,
          renderHtml: () => {
            const isLongBrief = rawTask.length > 260 || rawTask.split('\n').length > 6;
            const clampCls = isLongBrief && !briefExpanded ? ' clamped' : '';
            const ctxId = `ctx-${it.id}`;
            const ctxOpen = openSubDetailIds.has(ctxId) ? ' open' : '';
            return `<div class="brief-card">
              <div class="brief-head">
                <span>${esc(t.briefTitle)}</span>
                ${
                  isLongBrief
                    ? `<button type="button" id="btn-toggle-brief" class="expand-link">${esc(
                        briefExpanded ? t.briefCollapse : t.briefExpand,
                      )}</button>`
                    : ''
                }
              </div>
              <div id="brief-body" class="msg-assistant brief-body${clampCls}">${renderMarkdown(rawTask)}</div>
              ${
                ctxText
                  ? `<details class="brief-ctx" data-det-id="${esc(ctxId)}"${ctxOpen}>
                      <summary>${ICONS.chevronRight} <span>${esc(t.briefCtx)}</span></summary>
                      <pre>${esc(ctxText)}</pre>
                    </details>`
                  : ''
              }
            </div>`;
          },
        });
        continue;
      }

      if (it.kind === 'user') {
        const txt = it.text || '';
        const pendingFlag = Boolean(it.pending);
        itemSpecs.push({
          key: `user:${rawKeyId}`,
          sig: `${loc}|${pendingFlag ? '1' : '0'}|${txt}`,
          renderHtml: () => {
            const lineCount = txt.split('\n').length;
            const isLongUser = lineCount > 20 || txt.length > 1000;
            const isExpanded = expandedUserMsgIds.has(it.id);
            const clampCls = isLongUser && !isExpanded ? ' clamped' : '';
            return `<div class="user-wrap">
              <div class="msg-user${clampCls}" data-uid="${esc(it.id)}">${esc(txt)}</div>
              ${
                isLongUser
                  ? `<button type="button" class="user-toggle" data-uid="${esc(it.id)}" data-lines="${lineCount}">${esc(
                      isExpanded ? t.userCollapse : t.userExpand(lineCount),
                    )}</button>`
                  : ''
              }
              ${pendingFlag ? `<div class="msg-pending">${esc(t.pendingSend)}</div>` : ''}
            </div>`;
          },
        });
        continue;
      }

      if (it.kind === 'task_result') {
        const rawTitle = String(it.title || '').trim();
        const rawOutput = String(it.output || '').trim();
        if (!rawTitle && !rawOutput) continue;
        itemSpecs.push({
          key: `tres:${rawKeyId}`,
          sig: `${loc}|${rawTitle}|${it.output || ''}`,
          renderHtml: () => {
            const bannerTitle = rawTitle || t.taskResultFallbackTitle;
            const detId = `banner-${it.id}`;
            const isOpen = openSubDetailIds.has(detId) ? ' open' : '';
            return `<details class="task-banner" data-det-id="${esc(detId)}"${isOpen}>
              <summary>
                <span>${esc(bannerTitle)}</span>
                <span class="trace-chev">${ICONS.chevronRight}</span>
              </summary>
              ${rawOutput ? `<pre>${esc(it.output)}</pre>` : ''}
            </details>`;
          },
        });
        continue;
      }

      if (it.kind === 'steps_card') {
        const steps = Array.isArray(it.steps) ? it.steps : [];
        if (!steps.length) continue;
        const stepsSig = JSON.stringify(steps);
        itemSpecs.push({
          key: `steps:${rawKeyId}`,
          sig: `${loc}|${stepsSig}`,
          renderHtml: () => {
            const rowsHtml = steps
              .map((s) => {
                const st = String(s.status || 'pending');
                let rowCls = 'pending';
                let icoHtml = '<span class="step-ico pending" aria-hidden="true"></span>';
                if (st === 'in_progress' || st === 'active') {
                  rowCls = 'active';
                  icoHtml = '<span class="step-ico active" aria-hidden="true">⠿</span>';
                } else if (st === 'done') {
                  rowCls = 'done';
                  icoHtml = '<span class="step-ico done" aria-hidden="true">✓</span>';
                } else if (st === 'failed') {
                  rowCls = 'failed';
                  icoHtml = '<span class="step-ico failed" aria-hidden="true">!</span>';
                } else if (st === 'skipped') {
                  rowCls = 'skipped';
                  icoHtml = '<span class="step-ico skipped" aria-hidden="true">–</span>';
                }
                return `<div class="steps-row ${rowCls}">${icoHtml}<span>${esc(s.title)}</span></div>`;
              })
              .join('');
            return `<div class="steps-card">${rowsHtml}</div>`;
          },
        });
        continue;
      }

      if (it.kind === 'trace') {
        const isLiveTail = isThreadRunning && idx === items.length - 1;
        const baseDur = Math.max(1, Number(it.durationSec) || 1);
        const lastCall =
          Array.isArray(it.calls) && it.calls.length > 0 ? it.calls[it.calls.length - 1] : null;
        const lastEntry =
          Array.isArray(it.entries) && it.entries.length > 0
            ? it.entries[it.entries.length - 1]
            : null;
        const summarizeTraceTailItem = (item) =>
          item
            ? `${item.running ? 1 : 0}:${item.done ? 1 : 0}:${item.exitCode ?? ''}:${(item.outputPreview || '').length}:${(item.diffPreview || '').length}:${(item.text || '').length}`
            : '';
        const traceSig = isLiveTail
          ? `${loc}|live|${baseDur}|${it.startedAt || ''}|${JSON.stringify([
              it.activeHeader || '',
              it.lastFocus || '',
              it.calls || null,
              it.entries || null,
            ])}`
          : `${loc}|hist|${baseDur}|${it.calls?.length || 0}|${it.entries?.length || 0}|${summarizeTraceTailItem(lastCall)}|${summarizeTraceTailItem(lastEntry)}`;
        itemSpecs.push({
          key: `trace:${rawKeyId}`,
          sig: traceSig,
          renderHtml: () => {
            const shouldOpen = isLiveTail
              ? !closedLiveTraceIds.has(it.id)
              : openTraceIds.has(it.id);

            let durSec = baseDur;
            if (isLiveTail && it.startedAt) {
              const elapsed = Math.round((Date.now() - Date.parse(it.startedAt)) / 1000);
              if (Number.isFinite(elapsed) && elapsed > durSec) {
                durSec = Math.min(86400, elapsed);
              }
            }

            let liveHeaderText = '';
            if (isLiveTail) {
              const toolEntries =
                Array.isArray(it.calls) && it.calls.length > 0
                  ? it.calls
                  : Array.isArray(it.entries)
                    ? it.entries.filter((e) => e && e.kind === 'tool')
                    : [];
              const hasRunningTool = toolEntries.some((e) => Boolean(e && e.running));
              const allToolsDone =
                toolEntries.length > 0 &&
                !hasRunningTool &&
                toolEntries.every((e) => Boolean(e && e.done));
              liveHeaderText = allToolsDone
                ? localizeActiveTraceHeader(it.lastFocus) || t.thinkingLive
                : localizeActiveTraceHeader(it.activeHeader) ||
                  localizeActiveTraceHeader(it.lastFocus) ||
                  t.thinkingLive;
            }

            const summaryInner = isLiveTail
              ? `<span class="animate-shimmer-text">${esc(liveHeaderText)}</span><span class="trace-dur">${esc(fmtWorkedDuration(durSec))}</span><span class="trace-chev">${ICONS.chevronRight}</span>`
              : `<span>${esc(t.workedFor(fmtWorkedDuration(durSec)))}</span><span class="trace-chev">${ICONS.chevronRight}</span>`;

            return `<details class="trace-box${isLiveTail ? ' live-open' : ''}" data-trace-id="${esc(it.id)}" data-live-tail="${isLiveTail ? '1' : '0'}"${shouldOpen ? ' open' : ''}>
              <summary>${summaryInner}</summary>
              <div class="trace-body" data-trace-hydrated="${shouldOpen ? '1' : '0'}">${
                shouldOpen ? renderTraceEntriesHtml(it) : ''
              }</div>
            </details>`;
          },
        });
        continue;
      }

      if (it.kind === 'assistant') {
        if (it.isProgress) {
          const progTxt = it.text || '';
          itemSpecs.push({
            key: `ast:${rawKeyId}:p`,
            sig: `${loc}|p|${progTxt}`,
            renderHtml: () => `<div class="msg-progress">${renderInlineMd(progTxt)}</div>`,
          });
          continue;
        }
        const showFoot = Boolean(it.showFooter);
        const turnTs = showFoot ? String(it.createdAt || '').trim() : '';
        const astText = it.text || '';
        itemSpecs.push({
          key: `ast:${rawKeyId}:f`,
          sig: `${loc}|f|${showFoot ? '1' : '0'}|${turnTs}|${astText}`,
          renderHtml: () => {
            const turnAgo = showFoot ? relTimeAgo(it.createdAt) : '';
            const footHtml = showFoot
              ? `<div class="msg-foot">
                <button type="button" class="msg-copy-ico" data-copy-msg="${esc(it.id)}" title="${esc(t.copyBtn)}">${ICONS.copy}</button>
                ${
                  turnAgo
                    ? `<span class="msg-foot-time"${turnTs ? ` data-rel-ts="${esc(turnTs)}" data-rel-fmt="ago"` : ''}>${esc(turnAgo)}</span>`
                    : ''
                }
              </div>`
              : '';
            return `<div class="assistant-wrap">
              <div class="msg-assistant">${renderMarkdown(astText)}</div>
              ${footHtml}
            </div>`;
          },
        });
        continue;
      }

      if (it.kind === 'error') {
        const errTxt = it.text || '';
        itemSpecs.push({
          key: `err:${rawKeyId}`,
          sig: `${loc}|${errTxt}`,
          renderHtml: () => `<div class="msg-err">${esc(errTxt)}</div>`,
        });
      }
    }

    if (!itemSpecs.length) {
      elChatStream.innerHTML = `<div class="empty">${esc(t.emptyChat)}</div>`;
      return;
    }

    const triggerLoadEarlier = () => {
      if (!Array.isArray(lastRenderedItems) || !lastRenderedItems.length) return;
      const prevH = elChatStream.scrollHeight;
      const prevTop = elChatStream.scrollTop;
      if (typeof threadVisibleCount === 'number') {
        threadVisibleCount += pageSize;
      }
      renderThreadItems(lastRenderedItems, false, {
        preserveScrollFromBottom: true,
        prevScrollHeight: prevH,
        prevScrollTop: prevTop,
      });
    };

    const toggleBriefCard = (btn) => {
      briefExpanded = !briefExpanded;
      const bodyEl = document.getElementById('brief-body');
      if (bodyEl) bodyEl.classList.toggle('clamped', !briefExpanded);
      if (btn) btn.textContent = briefExpanded ? L().briefCollapse : L().briefExpand;
    };

    const toggleUserMessage = (btn) => {
      const uid = btn?.dataset?.uid;
      if (!uid) return;
      const escapedUid =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(uid)
          : String(uid).replace(/["\\]/g, '\\$&');
      const box = elChatStream.querySelector(`.msg-user[data-uid="${escapedUid}"]`);
      if (expandedUserMsgIds.has(uid)) {
        expandedUserMsgIds.delete(uid);
        if (box) box.classList.add('clamped');
        btn.textContent = L().userExpand(btn.dataset.lines);
      } else {
        addExpandedUserMsgId(uid);
        if (box) box.classList.remove('clamped');
        btn.textContent = L().userCollapse;
      }
    };

    const isRealStreamDom = Boolean(
      typeof elChatStream.nodeType === 'number' &&
        typeof elChatStream.addEventListener === 'function' &&
        typeof elChatStream.insertBefore === 'function' &&
        typeof elChatStream.replaceChildren === 'function' &&
        typeof document !== 'undefined' &&
        typeof document.createElement === 'function' &&
        typeof document.createDocumentFragment === 'function',
    );

    if (isRealStreamDom) {
      if (elChatStream.dataset && elChatStream.dataset.streamItemDelegated !== '1') {
        elChatStream.dataset.streamItemDelegated = '1';
        elChatStream.addEventListener('click', (e) => {
          const loadBtn = e.target?.closest?.('button[data-action="load-earlier"]');
          if (loadBtn) {
            triggerLoadEarlier();
            return;
          }
          const briefBtn = e.target?.closest?.('#btn-toggle-brief');
          if (briefBtn) {
            toggleBriefCard(briefBtn);
            return;
          }
          const userToggleBtn = e.target?.closest?.('.user-toggle');
          if (userToggleBtn) {
            toggleUserMessage(userToggleBtn);
          }
        });
      }
      if (elChatStream.dataset && elChatStream.dataset.streamToggleDelegated !== '1') {
        elChatStream.dataset.streamToggleDelegated = '1';
        elChatStream.addEventListener(
          'toggle',
          (e) => {
            const det = e.target;
            if (!det) return;
            if (det.classList?.contains?.('trace-box')) {
              const id = det.dataset?.traceId;
              if (!id) return;
              if (det.dataset?.liveTail === '1') {
                if (det.open) closedLiveTraceIds.delete(id);
                else closedLiveTraceIds.add(id);
              } else {
                if (det.open) openTraceIds.add(id);
                else openTraceIds.delete(id);
              }
              if (det.open) {
                hydrateTraceBox(det);
              }
              return;
            }
            const detId = det.dataset?.detId;
            if (detId) {
              if (det.open) openSubDetailIds.add(detId);
              else openSubDetailIds.delete(detId);
            }
          },
          true,
        );
      }

      bindStreamInteractiveElements(elChatStream);

      const createSpecNode = (spec) => {
        const tmp = document.createElement('div');
        tmp.innerHTML = spec.renderHtml().trim();
        const node = tmp.firstElementChild;
        if (node && node.dataset) {
          node.dataset.streamKey = spec.key;
          node.dataset.streamSig = spec.sig;
        }
        return node;
      };

      const existingChildren = elChatStream.children ? [...elChatStream.children] : [];
      let allMatchExactly = existingChildren.length === itemSpecs.length;
      if (allMatchExactly) {
        for (let i = 0; i < itemSpecs.length; i += 1) {
          const ch = existingChildren[i];
          const sp = itemSpecs[i];
          if (!ch?.dataset || ch.dataset.streamKey !== sp.key || ch.dataset.streamSig !== sp.sig) {
            allMatchExactly = false;
            break;
          }
        }
      }

      if (!allMatchExactly) {
        const desiredKeys = new Set(itemSpecs.map((s) => s.key));
        const existingByKey = new Map();
        for (const ch of existingChildren) {
          const k = ch?.dataset?.streamKey || '';
          if (k && desiredKeys.has(k) && !existingByKey.has(k)) {
            existingByKey.set(k, ch);
          } else {
            ch?.remove?.();
          }
        }

        let cursor = elChatStream.firstElementChild || null;
        let pendingFrag = null;
        const flushFragBefore = (refNode) => {
          if (!pendingFrag) return;
          elChatStream.insertBefore(pendingFrag, refNode || null);
          pendingFrag = null;
        };

        for (let i = 0; i < itemSpecs.length; i += 1) {
          const spec = itemSpecs[i];
          const existingNode = existingByKey.get(spec.key);
          if (!existingNode) {
            const freshNode = createSpecNode(spec);
            if (freshNode) {
              if (!pendingFrag) pendingFrag = document.createDocumentFragment();
              pendingFrag.appendChild(freshNode);
            }
            continue;
          }

          flushFragBefore(cursor);
          let activeNode = existingNode;
          if (existingNode.dataset?.streamSig !== spec.sig) {
            const replacedNode = createSpecNode(spec);
            if (replacedNode) {
              const wasCursor = cursor === existingNode;
              const nextSib = wasCursor ? existingNode.nextElementSibling || null : cursor;
              if (typeof elChatStream.replaceChild === 'function') {
                elChatStream.replaceChild(replacedNode, existingNode);
              } else {
                existingNode.remove?.();
                elChatStream.insertBefore(replacedNode, nextSib);
              }
              activeNode = replacedNode;
              if (wasCursor) cursor = replacedNode;
            }
          }

          if (activeNode === cursor) {
            cursor = activeNode.nextElementSibling || null;
          } else {
            elChatStream.insertBefore(activeNode, cursor || null);
          }
        }
        flushFragBefore(null);
      }
    } else {
      elChatStream.innerHTML = itemSpecs.map((s) => s.renderHtml()).join('');

      const loadEarlierBtn =
        typeof elChatStream.querySelector === 'function'
          ? elChatStream.querySelector('button[data-action="load-earlier"]')
          : null;
      if (loadEarlierBtn) {
        loadEarlierBtn.addEventListener('click', triggerLoadEarlier);
      }

      bindStreamInteractiveElements(elChatStream);

      const briefBtn = document.getElementById('btn-toggle-brief');
      if (briefBtn) {
        briefBtn.addEventListener('click', () => {
          toggleBriefCard(briefBtn);
        });
      }

      elChatStream.querySelectorAll('.user-toggle').forEach((btn) => {
        btn.addEventListener('click', () => {
          toggleUserMessage(btn);
        });
      });

      elChatStream.querySelectorAll('details.trace-box').forEach((det) => {
        det.addEventListener('toggle', () => {
          const id = det.dataset.traceId;
          if (!id) return;
          if (det.dataset.liveTail === '1') {
            if (det.open) closedLiveTraceIds.delete(id);
            else closedLiveTraceIds.add(id);
          } else {
            if (det.open) openTraceIds.add(id);
            else openTraceIds.delete(id);
          }
          if (det.open) {
            hydrateTraceBox(det);
          }
        });
      });

      if (typeof bindSubDetailsToggleEvents === 'function') {
        bindSubDetailsToggleEvents(elChatStream);
      }
    }

    if (preserveScrollFromBottom && Number.isFinite(opts.prevScrollHeight)) {
      const deltaH = elChatStream.scrollHeight - opts.prevScrollHeight;
      elChatStream.scrollTop = Math.max(0, (opts.prevScrollTop || 0) + deltaH);
    } else if (wasNearBottom) {
      elChatStream.scrollTop = elChatStream.scrollHeight;
    } else {
      elChatStream.scrollTop = prevScrollTop;
    }
  }

  function autoResizeInput() {
    elChatInput.style.height = 'auto';
    elChatInput.style.height = `${Math.min(elChatInput.scrollHeight, 132)}px`;
    syncSendButtonState();
  }

  async function openThreadDrawer(threadId) {
    if (!threadId) return;
    if (typeof abortOpenExternalCodexRequest === 'function') {
      abortOpenExternalCodexRequest();
    }
    if (typeof openExternalCodexSessionId !== 'undefined') {
      openExternalCodexSessionId = '';
      openExternalCodexSessionObj = null;
    }
    if (typeof openExternalCodexStamp !== 'undefined') {
      openExternalCodexStamp = '';
    }
    if (typeof applyExternalReadOnlyUiState === 'function') {
      applyExternalReadOnlyUiState(false);
    }
    abortOpenThreadRequest();
    closeModelMenu({ restoreHeader: false });
    if (typeof resetSlashComposerState === 'function') {
      resetSlashComposerState({ resetCatalog: false });
    }
    clearToast({ target: 'board', onlyTone: 'err' });
    clearToast({ target: 'thread' });
    settingsScreenOpen = false;
    if (elSettingsScreen) elSettingsScreen.hidden = true;
    boardScrollTop = elBoardBody.scrollTop;
    openThreadId = threadId;
    openThreadEpochRetryCount = 0;
    lastThreadStamp = '';
    lastRenderedItems = null;
    openTraceIds.clear();
    closedLiveTraceIds.clear();
    openSubDetailIds.clear();
    if (typeof expandedUserMsgIds !== 'undefined') expandedUserMsgIds.clear();
    if (typeof threadVisibleCount !== 'undefined') {
      threadVisibleCount =
        typeof THREAD_HISTORY_PAGE_SIZE === 'number' ? THREAD_HISTORY_PAGE_SIZE : 40;
    }
    briefExpanded = false;

    const preview =
      cachedThreads.find((x) => x.threadId === threadId) ||
      (typeof cachedArchivedThreads !== 'undefined'
        ? cachedArchivedThreads.find((x) => x.threadId === threadId)
        : null);
    const wasWaiting = preview && preview.bucket === 'waiting';
    if (wasWaiting) {
      optimisticallyMarkThreadIdle(threadId);
    }
    if (preview) {
      renderThreadHeader(preview);
    } else {
      const chatTidEl = document.getElementById('chat-tid');
      if (chatTidEl) {
        chatTidEl.textContent = '';
        chatTidEl.title = '';
        if (chatTidEl.dataset) chatTidEl.dataset.threadId = '';
      }
      const titleEl = document.getElementById('chat-title-text');
      if (titleEl) {
        titleEl.textContent = '';
        titleEl.title = '';
      }
      const bannerEl = document.getElementById('composer-model-banner');
      if (bannerEl) {
        bannerEl.hidden = true;
        bannerEl.innerHTML = '';
        if (bannerEl.dataset) bannerEl.dataset.renderedKey = '';
      }
    }

    if (lastSnap && Array.isArray(lastSnap.threads)) {
      const otherRunning = lastSnap.threads.filter(
        (x) => !x.archived && x.bucket === 'working' && x.threadId !== threadId,
      ).length;
      document.getElementById('other-running-badge').textContent =
        otherRunning > 0 ? `${otherRunning}` : '';
    }

    elBoardScreen.hidden = true;
    const wasThreadHidden = Boolean(elThreadScreen.hidden);
    elThreadScreen.hidden = false;
    if (!wasThreadHidden) {
      elThreadScreen.classList.remove('screen-slide');
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => elThreadScreen.classList.add('screen-slide'));
      } else {
        elThreadScreen.classList.add('screen-slide');
      }
    } else {
      elThreadScreen.classList.add('screen-slide');
    }
    if (typeof syncLiveDurationTimer === 'function') syncLiveDurationTimer();

    elChatStream.innerHTML = renderSkeletonLoader();
    const previewIsCodex = typeof isCodexThread === 'function' && isCodexThread(preview);
    const shouldPrewarmCodexProbe = () =>
      typeof loadCodexProbe === 'function' &&
      (typeof lastCodexProbe === 'undefined' ||
        !lastCodexProbe ||
        (lastCodexProbe.installed !== false && !lastCodexProbe.models?.length));
    const triggerPrewarmCodexProbe = () => {
      Promise.resolve(loadCodexProbe(false)).then(() => {
        if (
          openThreadId === threadId &&
          modelMenuOpen &&
          typeof renderModelMenu === 'function'
        ) {
          renderModelMenu();
        }
      });
    };
    let prewarmedProbe = false;
    if (previewIsCodex && shouldPrewarmCodexProbe()) {
      prewarmedProbe = true;
      triggerPrewarmCodexProbe();
    }
    await refreshOpenThread(true, true);
    if (
      !prewarmedProbe &&
      openThreadId === threadId &&
      typeof isCodexThread === 'function' &&
      isCodexThread(openThreadObj) &&
      shouldPrewarmCodexProbe()
    ) {
      triggerPrewarmCodexProbe();
    }
    if (typeof supportsSlashCommands === 'function' && supportsSlashCommands() && typeof loadSlashCatalog === 'function') {
      loadSlashCatalog(false);
    }
    autoResizeInput();
    elChatInput.focus();
  }

  function closeThreadDrawer({ refresh = true } = {}) {
    abortOpenThreadRequest();
    if (typeof abortOpenExternalCodexRequest === 'function') {
      abortOpenExternalCodexRequest();
    }
    closeModelMenu({ restoreHeader: false });
    if (typeof resetSlashComposerState === 'function') {
      resetSlashComposerState({ resetCatalog: false });
    }
    clearToast({ target: 'board', onlyTone: 'err' });
    clearToast({ target: 'thread' });
    openThreadId = '';
    openThreadObj = null;
    if (typeof openExternalCodexSessionId !== 'undefined') {
      openExternalCodexSessionId = '';
      openExternalCodexSessionObj = null;
    }
    if (typeof openExternalCodexStamp !== 'undefined') {
      openExternalCodexStamp = '';
    }
    if (typeof applyExternalReadOnlyUiState === 'function') {
      applyExternalReadOnlyUiState(false);
    }
    openThreadEpochRetryCount = 0;
    lastThreadStamp = '';
    lastRenderedItems = null;
    openTraceIds.clear();
    closedLiveTraceIds.clear();
    openSubDetailIds.clear();
    if (typeof expandedUserMsgIds !== 'undefined') expandedUserMsgIds.clear();
    if (typeof threadVisibleCount !== 'undefined') {
      threadVisibleCount =
        typeof THREAD_HISTORY_PAGE_SIZE === 'number' ? THREAD_HISTORY_PAGE_SIZE : 40;
    }
    lastBoardKey = '';
    const bannerEl = document.getElementById('composer-model-banner');
    if (bannerEl) {
      bannerEl.hidden = true;
      bannerEl.innerHTML = '';
      if (bannerEl.dataset) bannerEl.dataset.renderedKey = '';
    }
    elThreadScreen.hidden = true;
    elBoardScreen.hidden = false;
    elBoardBody.scrollTop = boardScrollTop;
    if (typeof syncLiveDurationTimer === 'function') syncLiveDurationTimer();
    if (typeof refreshRelativeTimeElements === 'function') refreshRelativeTimeElements();
    if (refresh !== false) {
      refreshBoard(true);
    }
  }

  async function refreshOpenThread(forceBottom = false, markRead = false) {
    if (!openThreadId || (isPanelHidden() && !forceBottom)) return;
    if (threadRefreshInFlight) {
      if (!forceBottom) return;
      abortOpenThreadRequest();
    }
    const reqSeq = ++openThreadReqSeq;
    const reqEpoch = scopeEpoch;
    const reqThreadId = openThreadId;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    openThreadAbortController = controller;
    threadRefreshInFlight = true;
    let needsEpochResync = false;

    try {
      const qs = new URLSearchParams(
        buildScopePayload({
          threadId: reqThreadId,
          stamp: forceBottom ? '' : lastThreadStamp,
          markRead: markRead ? '1' : '0',
        }),
      );
      const url = `/api/thread_messages?${qs}`;
      const { data } = await fetchJsonWithTimeout(
        url,
        { method: 'GET' },
        {
          timeoutMs: API_READ_TIMEOUT_MS,
          signal: controller ? controller.signal : null,
        },
      );
      if (reqSeq !== openThreadReqSeq) return;
      if (reqEpoch !== scopeEpoch && openThreadId === reqThreadId && lastRenderedItems === null) {
        needsEpochResync = true;
      }
      if (reqEpoch !== scopeEpoch || openThreadId !== reqThreadId) return;
      if (!data || typeof data !== 'object') {
        if (lastRenderedItems === null) {
          renderThreadLoadError(L().apiInvalidJsonErr);
        }
        return;
      }
      if (data.locale) applyLocale(data.locale);
      if (!data.ok) {
        renderThreadLoadError(data.error || L().threadLoadErrFallback);
        return;
      }
      openThreadEpochRetryCount = 0;
      if (typeof clearExpiredToastOnRecovery === 'function') {
        clearExpiredToastOnRecovery({ prevLiveOk: true });
      }
      if (data.thread) renderThreadHeader(data.thread);
      if (!data.unchanged && Array.isArray(data.items)) {
        lastThreadStamp = data.stamp || '';
        renderThreadItems(data.items, forceBottom);
        if (elChatStream) elChatStream._lastRelRefreshAt = Date.now();
      } else if (
        data.unchanged &&
        Array.isArray(lastRenderedItems) &&
        openThreadObj &&
        !openThreadObj.archived &&
        openThreadObj.runState === 'RUN_STATE_RUNNING'
      ) {
        // Keep live tail elapsed seconds ticking smoothly even between transcript writes
        const liveDurEl = elChatStream.querySelector('details.trace-box[data-live-tail="1"] > summary > .trace-dur');
        const tailItem = lastRenderedItems[lastRenderedItems.length - 1];
        if (liveDurEl && tailItem?.kind === 'trace' && tailItem.startedAt) {
          const elapsed = Math.round((Date.now() - Date.parse(tailItem.startedAt)) / 1000);
          if (Number.isFinite(elapsed) && elapsed > 0) {
            liveDurEl.textContent = fmtWorkedDuration(Math.min(86400, elapsed));
          }
        }
        if (
          typeof refreshRelativeTimeElements === 'function' &&
          Date.now() - (elChatStream._lastRelRefreshAt || 0) >=
            (typeof REL_TIME_REFRESH_MIN_MS === 'number' ? REL_TIME_REFRESH_MIN_MS : 15_000)
        ) {
          refreshRelativeTimeElements(elChatStream);
          elChatStream._lastRelRefreshAt = Date.now();
        }
      } else if (data.unchanged && Array.isArray(lastRenderedItems)) {
        if (
          typeof refreshRelativeTimeElements === 'function' &&
          Date.now() - (elChatStream._lastRelRefreshAt || 0) >=
            (typeof REL_TIME_REFRESH_MIN_MS === 'number' ? REL_TIME_REFRESH_MIN_MS : 15_000)
        ) {
          refreshRelativeTimeElements(elChatStream);
          elChatStream._lastRelRefreshAt = Date.now();
        }
      } else if (lastRenderedItems === null) {
        lastThreadStamp = '';
        renderThreadLoadError(L().threadLoadErrFallback);
      }
    } catch (err) {
      if (err?.code === 'aborted' || reqSeq !== openThreadReqSeq || openThreadId !== reqThreadId) {
        return;
      }
      if (reqEpoch !== scopeEpoch) {
        if (lastRenderedItems === null) {
          needsEpochResync = true;
        }
        return;
      }
      if (lastRenderedItems === null) {
        renderThreadLoadError(err?.message || L().threadLoadErrFallback);
      }
    } finally {
      if (reqSeq === openThreadReqSeq) {
        threadRefreshInFlight = false;
        if (openThreadAbortController === controller) {
          openThreadAbortController = null;
        }
      }
      if (
        needsEpochResync &&
        openThreadId === reqThreadId &&
        lastRenderedItems === null &&
        openThreadEpochRetryCount < 3
      ) {
        openThreadEpochRetryCount += 1;
        Promise.resolve().then(() => {
          if (openThreadId === reqThreadId && lastRenderedItems === null) {
            refreshOpenThread(true, markRead);
          }
        });
      }
    }
  }

  async function sendChatFollowUp(options = {}) {
    if (typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId) return;
    if (!openThreadId) return;
    const { bypassHostCmdCheck = false } = options || {};
    const draftRawValue = elChatInput.value;
    const text = draftRawValue.trim();
    if (!text) return;
    const t = L();
    const slashCapOk = typeof supportsSlashCommands === 'function' && supportsSlashCommands();
    if (typeof closeSlashMenu === 'function') closeSlashMenu({ restoreHeader: false });

    const isCodexActive = typeof isCodexThread === 'function' && isCodexThread(openThreadObj);
    const isRunningNow = Boolean(
      openThreadObj &&
        !openThreadObj.archived &&
        (openThreadObj.runState === 'RUN_STATE_RUNNING' || openThreadObj.hasPendingBgTask === true),
    );
    if (isCodexActive && isRunningNow) {
      if (typeof flashToast === 'function') {
        flashToast(t.codexRunningFollowUpWarn || 'Current Codex turn is running.', 'warn', 4200);
      }
      if (typeof syncSendButtonState === 'function') syncSendButtonState();
      return;
    }

    if (
      !bypassHostCmdCheck &&
      !isCodexActive &&
      slashCapOk &&
      typeof detectHostCommandTrigger === 'function'
    ) {
      const hostTrigger = detectHostCommandTrigger(text);
      if (hostTrigger) {
        if (typeof showHostCommandBanner === 'function') {
          showHostCommandBanner(hostTrigger, text);
        }
        return;
      }
    }

    if (typeof clearHostCommandBanner === 'function') {
      clearHostCommandBanner();
    }

    const chosenSkillName =
      slashCapOk && typeof getAuthorizedActiveSkillName === 'function'
        ? getAuthorizedActiveSkillName(text)
        : '';
    const savedActiveSlashSkill =
      typeof activeSlashSkill !== 'undefined' ? activeSlashSkill : null;

    const targetThreadId = openThreadId;
    const tid = openThreadObj?.threadId || targetThreadId;
    const chosenModel =
      pendingModelByThread.get(tid) ||
      (targetThreadId !== tid ? pendingModelByThread.get(targetThreadId) : null) ||
      null;
    closeModelMenu();

    sendFollowUpInFlight = true;
    elSendBtn.disabled = true;
    elChatInput.value = '';
    if (typeof clearActiveSlashSkill === 'function') {
      clearActiveSlashSkill();
    }
    autoResizeInput();

    const tempWrap = document.createElement('div');
    tempWrap.className = 'user-wrap';
    tempWrap.innerHTML = `<div class="msg-user">${esc(text)}</div><div class="msg-pending">${esc(t.sending)}</div>`;
    elChatStream.appendChild(tempWrap);
    elChatStream.scrollTop = elChatStream.scrollHeight;
    elLiveBar.hidden = true;

    const removeTempBubble = () => {
      if (typeof tempWrap.remove === 'function') {
        tempWrap.remove();
      } else if (tempWrap.parentNode && typeof tempWrap.parentNode.removeChild === 'function') {
        tempWrap.parentNode.removeChild(tempWrap);
      }
    };
    const restoreDraftOnFailure = () => {
      if (elChatInput && !String(elChatInput.value || '').trim()) {
        elChatInput.value = draftRawValue;
      }
      if (
        savedActiveSlashSkill &&
        typeof activeSlashSkill !== 'undefined' &&
        !activeSlashSkill
      ) {
        activeSlashSkill = savedActiveSlashSkill;
        if (typeof renderComposerSkillBar === 'function') {
          renderComposerSkillBar();
        }
      }
    };

    try {
      const sendPayload = buildScopePayload({
        threadId: targetThreadId,
        message: text,
      }, { stripUnmatchedHostConv: true });
      if (chosenSkillName) {
        sendPayload.skillName = chosenSkillName;
      }
      if (chosenModel) {
        if (chosenModel.isCodex || (typeof isCodexThread === 'function' && isCodexThread(openThreadObj))) {
          sendPayload.model = chosenModel.modelId || chosenModel.id || '';
          if (chosenModel.reasoningEffort) {
            sendPayload.reasoningEffort = chosenModel.reasoningEffort;
          }
          sendPayload.modelDisplayName = sanitizeModelDisplayText(chosenModel.label || '');
        } else {
          sendPayload.model = chosenModel.id || chosenModel.modelId || chosenModel.modelEnum || '';
          sendPayload.modelEnum = chosenModel.modelEnum || '';
          if (chosenModel.modelOrAlias) sendPayload.modelOrAlias = chosenModel.modelOrAlias;
          sendPayload.modelDisplayName = sanitizeModelDisplayText(chosenModel.label || '');
        }
      }
      const res = await postApi('/api/thread_send', '/api/thread_send_get', sendPayload, {
        timeoutMs: 0,
        allowGetFallback: false,
        expectServerInfo: true,
      });
      if (!res?.ok || res.action !== 'send') {
        const errText =
          res?.errorCode === 'worktree_removed'
            ? res?.error || t.codexSendWorktreeRemovedErr || 'Worktree removed'
            : res?.error || (res?.ok ? t.slashSendInvalidActionErr : 'Error');
        removeTempBubble();
        restoreDraftOnFailure();
        if (typeof flashToast === 'function') {
          flashToast(errText, 'err', 0);
        }
      } else {
        if (typeof clearToast === 'function') {
          clearToast({ target: 'thread', onlyTone: 'err' });
        }
        if (chosenModel) {
          for (const key of new Set([tid, targetThreadId, res.thread?.threadId].filter(Boolean))) {
            if (pendingModelByThread.get(key) === chosenModel) {
              pendingModelByThread.delete(key);
            }
          }
        }
        if (openThreadId === targetThreadId) {
          if (res.thread) {
            renderThreadHeader(res.thread);
          } else if (chosenModel && openThreadObj) {
            renderThreadHeader(openThreadObj);
          }
        }
        lastThreadStamp = '';
        await refreshOpenThread(true, false);
      }
    } catch (e) {
      removeTempBubble();
      restoreDraftOnFailure();
      if (typeof flashToast === 'function') {
        flashToast(String(e?.message || e || 'Error'), 'err', 0);
      }
    } finally {
      sendFollowUpInFlight = false;
      if (typeof syncSendButtonState === 'function') {
        syncSendButtonState();
      } else {
        elSendBtn.disabled = false;
      }
      autoResizeInput();
      elChatInput.focus();
    }
  }

  function isSendButtonStopMode() {
    const hasText = Boolean(elChatInput?.value?.trim().length);
    const isRunning = Boolean(
      openThreadObj &&
        !openThreadObj.archived &&
        (openThreadObj.runState === 'RUN_STATE_RUNNING' || openThreadObj.hasPendingBgTask === true),
    );
    return isRunning && !hasText;
  }

  async function cancelRunningThread() {
    if (typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId) return;
    if (!openThreadId || !openThreadObj || openThreadObj.archived) return;
    const targetThreadId = openThreadId;
    const reqEpoch = scopeEpoch;
    const initialThreadLabel = String(
      openThreadObj?.localId ||
        openThreadObj?.displayId ||
        (/^thr-\d+$/i.test(targetThreadId) ? targetThreadId : ''),
    ).trim();
    const t = L();

    if (!supportsThreadCancel()) {
      flashToast(t.stopThreadUnsupportedErr, 'warn', 4200);
      return;
    }
    if (cancelingThreadIds.has(targetThreadId)) return;

    cancelingThreadIds.add(targetThreadId);
    syncSendButtonState();

    let resolvedLabel = initialThreadLabel;
    const formatCancelToast = (msg) => {
      if (openThreadId !== targetThreadId && resolvedLabel) {
        return `[${resolvedLabel}] ${msg}`;
      }
      return msg;
    };

    try {
      const payload = buildScopePayload({
        threadId: targetThreadId,
        killBackgroundTasks: true,
      }, { stripUnmatchedHostConv: true });
      const res = await postApi('/api/thread_cancel', '/api/thread_cancel_get', payload, {
        timeoutMs: 0,
        allowGetFallback: false,
        expectServerInfo: true,
      });
      if (!res?.ok || res.action !== 'cancel') {
        throw new Error(res?.error || L().stopThreadErr);
      }
      if (reqEpoch !== scopeEpoch) return;

      const returnedLabel = String(res.thread?.localId || res.thread?.displayId || '').trim();
      if (returnedLabel) {
        resolvedLabel = returnedLabel;
      }

      cancelingThreadIds.delete(targetThreadId);
      if (openThreadId === targetThreadId) {
        if (res.thread && typeof res.thread === 'object') {
          renderThreadHeader(res.thread);
        } else if (openThreadObj && openThreadObj.threadId === targetThreadId) {
          openThreadObj = {
            ...openThreadObj,
            runState: 'RUN_STATE_IDLE',
            hasPendingBgTask: false,
            activeTool: '',
            activeToolObj: null,
            bucket: 'idle',
            waitingReason: '',
          };
          renderThreadHeader(openThreadObj);
        }
        lastThreadStamp = '';
      }

      const lt = L();
      if (res.alreadyIdle) {
        flashToast(formatCancelToast(lt.stopThreadAlreadyIdleOk), 'ok', 2400);
      } else {
        flashToast(formatCancelToast(lt.stopThreadOk), 'ok', 2600);
      }

      if (openThreadId === targetThreadId) {
        await refreshOpenThread(false, false);
      } else if (!openThreadId && typeof refreshBoard === 'function') {
        await refreshBoard(false);
      }
    } catch (err) {
      if (reqEpoch !== scopeEpoch) return;
      const lt = L();
      let msg = err?.message || lt.stopThreadErr;
      if (err?.isBackendMismatch || err?.status === 404 || err?.status === 405) {
        msg = lt.stopThreadUnsupportedErr;
      }
      flashToast(formatCancelToast(msg), 'err', 4200);
    } finally {
      cancelingThreadIds.delete(targetThreadId);
      if (reqEpoch === scopeEpoch && openThreadId === targetThreadId) {
        syncSendButtonState();
      }
    }
  }

  function handleComposerPrimaryAction() {
    if (isSendButtonStopMode()) {
      return cancelRunningThread();
    }
    return sendChatFollowUp();
  }

  // ---------- Inline Preview Slash Command & Skill Autocomplete ----------
  function extractSlashTriggerAtCursor(value, selectionStart, selectionEnd = selectionStart) {
    const text = String(value ?? '');
    const cursor = Number.isInteger(selectionStart) ? selectionStart : text.length;
    const end = Number.isInteger(selectionEnd) ? selectionEnd : cursor;
    if (cursor !== end || cursor <= 0 || cursor > text.length) return null;
    const beforeCursor = text.slice(0, cursor);
    const lastNl = beforeCursor.lastIndexOf('\n');
    const lineStart = lastNl === -1 ? 0 : lastNl + 1;
    const linePrefix = beforeCursor.slice(lineStart);
    const match = linePrefix.match(/^([ \t]*)\/([a-zA-Z0-9._:-]*)$/);
    if (!match) return null;
    const slashIdx = lineStart + match[1].length;
    return {
      query: match[2],
      replaceStart: slashIdx,
      replaceEnd: cursor,
    };
  }

  function scoreSlashCommandItem(item, queryLower) {
    if (!queryLower) return 1;
    const nameLower = String(item?.name || '').toLowerCase();
    if (!nameLower) return 0;
    if (nameLower === queryLower) return 1000;
    if (nameLower.startsWith(queryLower)) return 800 - nameLower.length;
    const segments = nameLower.split(/[-_.:]/).filter(Boolean);
    if (segments.some((seg) => seg.startsWith(queryLower))) return 650 - nameLower.length;
    const subIdx = nameLower.indexOf(queryLower);
    if (subIdx !== -1) return 500 - subIdx * 2 - nameLower.length * 0.1;

    // Ordered subsequence fuzzy match in command name
    let qi = 0;
    let firstHit = -1;
    let lastHit = -1;
    for (let i = 0; i < nameLower.length && qi < queryLower.length; i++) {
      if (nameLower[i] === queryLower[qi]) {
        if (firstHit === -1) firstHit = i;
        lastHit = i;
        qi++;
      }
    }
    if (qi === queryLower.length) {
      const span = Math.max(1, lastHit - firstHit + 1);
      return 360 - span * 2 - firstHit;
    }

    const pluginLower = String(item?.pluginName || '').toLowerCase();
    if (pluginLower && pluginLower.includes(queryLower)) return 220;
    const srcLower = String(item?.sourceLabel || '').toLowerCase();
    if (srcLower && srcLower.includes(queryLower)) return 190;
    const descLower = String(item?.description || '').toLowerCase();
    if (descLower && descLower.includes(queryLower)) return 120;
    return 0;
  }

  function filterAndSortSlashCommands(skills = [], hostCommands = [], query = '') {
    const q = String(query || '').trim().toLowerCase();
    const filterGroup = (list) => {
      const safe = Array.isArray(list) ? list : [];
      if (!q) return safe.slice();
      return safe
        .map((item, idx) => ({ item, idx, score: scoreSlashCommandItem(item, q) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          const lenDiff = String(a.item?.name || '').length - String(b.item?.name || '').length;
          if (lenDiff !== 0) return lenDiff;
          return a.idx - b.idx;
        })
        .map((x) => x.item);
    };
    const matchedSkills = filterGroup(skills);
    const matchedHost = filterGroup(hostCommands);
    return {
      skills: matchedSkills,
      hostCommands: matchedHost,
      flat: [...matchedSkills, ...matchedHost],
    };
  }

  function extractLeadingSlashCommandClient(text) {
    const s = String(text || '');
    const match = s.match(/^[ \t]*\/([a-zA-Z0-9][a-zA-Z0-9._:-]{0,127})(?=[ \t\r\n]|$)/m);
    if (!match) return null;
    const afterStart = match.index + match[0].length;
    const nextNl = s.indexOf('\n', afterStart);
    const argsText = (nextNl === -1 ? s.slice(afterStart) : s.slice(afterStart, nextNl)).trim();
    return {
      name: match[1],
      command: `/${match[1]}`,
      argsText,
      matchStart: match.index,
      matchEnd: afterStart,
    };
  }

  function detectHostCommandTrigger(text) {
    const leading = extractLeadingSlashCommandClient(text);
    if (!leading) return null;
    const lower = leading.name.toLowerCase();
    const catalogHit = (slashCatalogState.hostCommands || []).find(
      (c) => String(c?.name || '').toLowerCase() === lower,
    );
    if (catalogHit) return catalogHit;
    if (HOST_MAIN_WINDOW_COMMAND_NAMES.has(lower)) {
      return {
        name: lower,
        command: `/${lower}`,
        kind: 'host_command',
        executionMode: 'main_window',
        description: '',
      };
    }
    return null;
  }

  function getAuthorizedActiveSkillName(text) {
    if (!activeSlashSkill?.name) return '';
    const leading = extractLeadingSlashCommandClient(text);
    if (!leading) return '';
    if (leading.name.toLowerCase() === String(activeSlashSkill.name).toLowerCase()) {
      return activeSlashSkill.name;
    }
    return '';
  }

  function buildSlashCatalogScopeKey() {
    return JSON.stringify([
      String(activeScopeKey || workspace || ''),
      String(openThreadId || ''),
      String(openThreadObj?.worktreePath || ''),
      String(curLocale || 'en'),
    ]);
  }

  async function loadSlashCatalog(forceRefresh = false) {
    if (!supportsSlashCommands()) return null;
    const scopeKey = buildSlashCatalogScopeKey();
    const now = Date.now();
    if (
      !forceRefresh &&
      slashCatalogState.key === scopeKey &&
      slashCatalogState.loadedAt > 0 &&
      now - slashCatalogState.loadedAt < 15_000
    ) {
      return slashCatalogState;
    }
    if (!forceRefresh && slashCatalogPromise && slashCatalogState.key === scopeKey) {
      return slashCatalogPromise;
    }

    const reqEpoch = scopeEpoch;
    const reqThreadId = openThreadId;
    slashCatalogState = {
      ...slashCatalogState,
      key: scopeKey,
      loading: true,
      error: '',
    };
    if (slashMenuOpen) renderSlashMenu();

    const run = (async () => {
      try {
        const qs = new URLSearchParams(
          buildScopePayload({
            ...(reqThreadId ? { threadId: reqThreadId } : {}),
            ...(forceRefresh ? { refresh: '1' } : {}),
          }, { stripUnmatchedHostConv: true }),
        );
        const { data } = await fetchJsonWithTimeout(
          `/api/commands?${qs}`,
          { method: 'GET' },
          { timeoutMs: API_READ_TIMEOUT_MS },
        );
        if (reqEpoch !== scopeEpoch || openThreadId !== reqThreadId) return null;
        if (data?.locale) applyLocale(data.locale);
        inspectServerInfo(data);
        if (!data?.ok) {
          slashCatalogState = {
            ...slashCatalogState,
            key: scopeKey,
            loading: false,
            error: String(data?.error || ''),
          };
        } else {
          slashCatalogState = {
            key: scopeKey,
            loading: false,
            loadedAt: Date.now(),
            skills: Array.isArray(data.skills) ? data.skills : [],
            hostCommands: Array.isArray(data.hostCommands) ? data.hostCommands : [],
            error: '',
          };
        }
        if (slashMenuOpen) renderSlashMenu();
        return slashCatalogState;
      } catch (err) {
        if (reqEpoch === scopeEpoch && openThreadId === reqThreadId) {
          slashCatalogState = {
            ...slashCatalogState,
            key: scopeKey,
            loading: false,
            error: String(err?.message || ''),
          };
          if (slashMenuOpen) renderSlashMenu();
        }
        return null;
      } finally {
        if (slashCatalogPromise === run) {
          slashCatalogPromise = null;
        }
      }
    })();

    slashCatalogPromise = run;
    return run;
  }

  function renderComposerSkillBar() {
    if (!elComposerSkillBar) return;
    if (!activeSlashSkill || !openThreadObj || openThreadObj.archived || !supportsSlashCommands()) {
      elComposerSkillBar.hidden = true;
      elComposerSkillBar.innerHTML = '';
      return;
    }
    const t = L();
    const srcText =
      t.slashSourceLabels?.[activeSlashSkill.source] ||
      activeSlashSkill.pluginName ||
      activeSlashSkill.sourceLabel ||
      '';
    const srcHtml = srcText
      ? `<span class="composer-skill-src">${esc(srcText)}</span>`
      : '';
    elComposerSkillBar.innerHTML = `<span class="composer-skill-chip"><span class="composer-skill-kicker">${esc(t.slashSkillChipLabel)}</span><span class="composer-skill-cmd">${esc(activeSlashSkill.command)}</span>${srcHtml}<button type="button" id="btn-clear-slash-skill" class="composer-skill-clear" title="${esc(t.slashSkillClearTip)}" aria-label="${esc(t.slashSkillClearTip)}">${ICONS.close}</button></span>`;
    elComposerSkillBar.hidden = false;
  }

  function clearActiveSlashSkill({ stripPrefix = false } = {}) {
    const prevName = activeSlashSkill?.name || '';
    activeSlashSkill = null;
    renderComposerSkillBar();
    if (stripPrefix && prevName && elChatInput) {
      const val = String(elChatInput.value || '');
      const escaped = prevName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`^[ \\t]*/${escaped}(?=[ \\t\\r\\n]|$)[ \\t]*`, 'im');
      if (re.test(val)) {
        elChatInput.value = val.replace(re, '');
        autoResizeInput();
      }
    }
  }

  function syncActiveSlashSkillWithInput() {
    if (!activeSlashSkill || !elChatInput) return;
    const val = String(elChatInput.value || '');
    const leading = extractLeadingSlashCommandClient(val);
    if (!leading || leading.name.toLowerCase() !== String(activeSlashSkill.name).toLowerCase()) {
      clearActiveSlashSkill();
    }
  }

  function renderHostCommandBanner() {
    if (!elComposerHostCmdBanner) return;
    if (!pendingHostCmdPrompt || !openThreadObj || openThreadObj.archived) {
      elComposerHostCmdBanner.hidden = true;
      elComposerHostCmdBanner.innerHTML = '';
      return;
    }
    const t = L();
    const cmd = pendingHostCmdPrompt.command || `/${pendingHostCmdPrompt.name}`;
    elComposerHostCmdBanner.innerHTML = `
      <div class="composer-host-cmd-head">
        <span class="composer-host-cmd-title">${esc(t.slashHostBannerTitle(cmd))}</span>
        <button type="button" class="toast-detail-btn toast-detail-close" data-host-cmd-action="dismiss" aria-label="${esc(t.slashHostBannerCancelBtn)}">×</button>
      </div>
      <div class="composer-host-cmd-desc">${esc(t.slashHostBannerDesc)}</div>
      <div class="composer-host-cmd-acts">
        <button type="button" class="btn-solid btn-xs" data-host-cmd-action="popout">${esc(t.slashHostBannerSwitchBtn)}</button>
        <button type="button" class="btn-secondary btn-xs" data-host-cmd-action="send-plain">${esc(t.slashHostBannerSendPlainBtn)}</button>
      </div>
    `;
    elComposerHostCmdBanner.hidden = false;
  }

  function showHostCommandBanner(hostItem, rawText) {
    pendingHostCmdPrompt = {
      name: hostItem.name,
      command: hostItem.command || `/${hostItem.name}`,
      rawText: String(rawText || `/${hostItem.name}`).trim(),
      item: hostItem,
    };
    renderHostCommandBanner();
  }

  function clearHostCommandBanner() {
    if (!pendingHostCmdPrompt && (!elComposerHostCmdBanner || elComposerHostCmdBanner.hidden)) return;
    pendingHostCmdPrompt = null;
    renderHostCommandBanner();
  }

  function closeSlashMenu({ keepFocus = false, restoreHeader = true } = {}) {
    if (!slashMenuOpen && (!elSlashMenu || elSlashMenu.hidden)) return;
    slashMenuOpen = false;
    slashMenuQuery = '';
    slashMenuReplaceRange = null;
    slashMenuActiveIndex = 0;
    slashMenuFilteredItems = [];
    if (elSlashMenu) {
      elSlashMenu.hidden = true;
      delete elSlashMenu.dataset.renderKey;
    }
    if (restoreHeader && openThreadObj && typeof renderThreadHeader === 'function') {
      renderThreadHeader(openThreadObj);
    }
    if (keepFocus && elChatInput) {
      elChatInput.focus();
    }
  }

  function resetSlashComposerState({ resetCatalog = false } = {}) {
    closeSlashMenu({ restoreHeader: false });
    activeSlashSkill = null;
    pendingHostCmdPrompt = null;
    renderComposerSkillBar();
    renderHostCommandBanner();
    if (resetCatalog) {
      slashCatalogState = {
        key: '',
        loading: false,
        loadedAt: 0,
        skills: [],
        hostCommands: [],
        error: '',
      };
      slashCatalogPromise = null;
    }
  }

  function scrollActiveSlashOptionIntoView() {
    if (!elSlashMenu || slashMenuOpen !== true) return;
    const activeEl = elSlashMenu.querySelector?.('.pt-slash-opt.active');
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  }

  function renderSlashMenu() {
    if (!elSlashMenu) return;
    if (!slashMenuOpen || !openThreadObj || openThreadObj.archived || !supportsSlashCommands()) {
      elSlashMenu.hidden = true;
      return;
    }
    const t = L();
    const isCodexCtx = typeof isCodexThread === 'function' && isCodexThread(openThreadObj);
    const codexSkipNames = new Set([
      'branch-session',
      'coord',
      'swarm',
      'swarm_monitor',
      'run-workflow',
      'teamwork',
      'goal',
      'compact',
      'schedule',
      'browser',
      'plan',
      'grill-me',
      'learn',
      'boost',
    ]);
    const rawSkills = Array.isArray(slashCatalogState.skills) ? slashCatalogState.skills : [];
    const skillsForMenu = isCodexCtx
      ? rawSkills.filter((item) => {
          if (!item || typeof item !== 'object' || item.kind === 'host_command') return false;
          const cname = String(item.name || item.command || '')
            .trim()
            .replace(/^\//, '')
            .toLowerCase();
          if (!cname || codexSkipNames.has(cname)) return false;
          const pLow = String(item.pluginName || '').trim().toLowerCase();
          const pidLow = String(item.pluginId || '').trim().toLowerCase();
          if (
            pidLow === 'agy-powertools' ||
            pidLow === 'project-threads' ||
            pidLow === 'apt' ||
            pLow === 'agy-powertools' ||
            pLow === 'project-threads' ||
            pLow === 'project threads' ||
            pLow === 'apt' ||
            pLow.startsWith('apt (')
          ) {
            return false;
          }
          return true;
        })
      : rawSkills;
    const filtered = filterAndSortSlashCommands(
      skillsForMenu,
      isCodexCtx ? [] : slashCatalogState.hostCommands,
      slashMenuQuery,
    );
    slashMenuFilteredItems = filtered.flat;
    if (slashMenuActiveIndex >= slashMenuFilteredItems.length) {
      slashMenuActiveIndex = Math.max(0, slashMenuFilteredItems.length - 1);
    }

    const renderKey = JSON.stringify([
      curLocale,
      isCodexCtx,
      slashCatalogState.loading && !slashCatalogState.loadedAt,
      slashMenuQuery,
      slashMenuActiveIndex,
      slashMenuFilteredItems.map((x) => `${x.kind}:${x.name}:${x.source}`),
    ]);
    if (elSlashMenu.dataset.renderKey === renderKey && !elSlashMenu.hidden) {
      return;
    }

    const renderOption = (item, flatIdx) => {
      const isActive = flatIdx === slashMenuActiveIndex;
      const isHost = item.kind === 'host_command';
      const srcLabel = isHost
        ? t.slashHostBadge
        : t.slashSourceLabels?.[item.source] || item.sourceLabel || item.source || '';
      const descText =
        item.descriptions?.[curLocale] || item.descriptions?.en || item.description || '';
      const pluginHtml =
        !isHost && item.pluginName
          ? `<span class="pt-slash-plugin" title="${esc(item.pluginName)}">${esc(item.pluginName)}</span>`
          : '';
      const badgeHtml = srcLabel
        ? `<span class="pt-slash-badge${isHost ? ' is-host' : ''}"${isHost ? ` title="${esc(t.slashHostBadgeTip)}"` : ''}>${esc(srcLabel)}</span>`
        : '';
      const descHtml = descText
        ? `<div class="pt-slash-desc" title="${esc(descText)}">${esc(descText)}</div>`
        : '';
      return `<button type="button" class="pt-slash-opt${isActive ? ' active' : ''}" role="option" aria-selected="${isActive ? 'true' : 'false'}" data-slash-idx="${flatIdx}" data-slash-kind="${esc(item.kind)}" data-slash-name="${esc(item.name)}"><div class="pt-slash-opt-top"><span class="pt-slash-opt-left"><span class="pt-slash-cmd">${esc(item.command || `/${item.name}`)}</span>${pluginHtml}</span>${badgeHtml}</div>${descHtml}</button>`;
    };

    let listHtml = '';
    if (slashCatalogState.loading && !slashCatalogState.loadedAt && slashMenuFilteredItems.length === 0) {
      listHtml = `<div class="pt-slash-empty">${esc(t.slashMenuLoading)}</div>`;
    } else if (slashMenuFilteredItems.length === 0) {
      const emptyMsg =
        isCodexCtx && !slashMenuQuery && t.slashCodexEmptyHint
          ? t.slashCodexEmptyHint
          : t.slashMenuEmpty;
      listHtml = `<div class="pt-slash-empty">${esc(emptyMsg)}</div>`;
    } else {
      const parts = [];
      let flatIdx = 0;
      if (filtered.skills.length > 0) {
        parts.push(`<div class="pt-slash-group-hdr"><span>${esc(t.slashGroupSkills)}</span></div>`);
        for (const item of filtered.skills) {
          parts.push(renderOption(item, flatIdx++));
        }
      }
      if (filtered.hostCommands.length > 0) {
        parts.push(
          `<div class="pt-slash-group-hdr${filtered.skills.length > 0 ? ' is-host' : ''}"><span>${esc(t.slashGroupHost)}</span></div>`,
        );
        for (const item of filtered.hostCommands) {
          parts.push(renderOption(item, flatIdx++));
        }
      }
      listHtml = parts.join('');
    }

    elSlashMenu.innerHTML = `<div class="pt-slash-menu-card"><div class="pt-slash-list">${listHtml}</div></div>`;
    elSlashMenu.dataset.renderKey = renderKey;
    elSlashMenu.hidden = false;
    scrollActiveSlashOptionIntoView();
  }

  function moveSlashMenuSelection(delta) {
    if (!slashMenuOpen || !slashMenuFilteredItems.length) return;
    const len = slashMenuFilteredItems.length;
    slashMenuActiveIndex = (slashMenuActiveIndex + delta + len) % len;
    renderSlashMenu();
  }

  function syncSlashMenuFromInput() {
    if (!elChatInput || !openThreadObj || openThreadObj.archived || !supportsSlashCommands()) {
      closeSlashMenu();
      return;
    }
    const trigger = extractSlashTriggerAtCursor(
      elChatInput.value,
      elChatInput.selectionStart,
      elChatInput.selectionEnd,
    );
    if (!trigger) {
      closeSlashMenu();
      return;
    }
    if (modelMenuOpen) closeModelMenu({ restoreHeader: false });
    const queryChanged =
      !slashMenuOpen ||
      slashMenuQuery !== trigger.query ||
      slashMenuReplaceRange?.start !== trigger.replaceStart;
    slashMenuOpen = true;
    slashMenuQuery = trigger.query;
    slashMenuReplaceRange = { start: trigger.replaceStart, end: trigger.replaceEnd };
    if (queryChanged) {
      slashMenuActiveIndex = 0;
    }
    renderThreadHeader(openThreadObj);
    renderSlashMenu();
    loadSlashCatalog(false);
  }

  async function executeHostCommandJump(cmdText) {
    const t = L();
    const cleanCmd = String(cmdText || '').trim();
    if (!cleanCmd) return;
    await copyText(cleanCmd, '');
    const convId = openThreadObj?.conversationId || '';
    if (convId && typeof popoutToMainCanvas === 'function') {
      popoutToMainCanvas(convId);
      flashToast(t.slashHostPopoutToast(cleanCmd), 'ok', 4200);
    } else {
      flashToast(t.slashHostCopiedToast(cleanCmd), 'ok', 3600);
    }
  }

  function selectSlashCommandItem(item) {
    if (!item || !elChatInput) return;
    const val = String(elChatInput.value || '');
    const range =
      slashMenuReplaceRange ||
      extractSlashTriggerAtCursor(val, elChatInput.selectionStart, elChatInput.selectionEnd) || {
        start: 0,
        end: val.length,
      };
    const before = val.slice(0, range.start);
    const after = val.slice(range.end);

    if (item.kind === 'host_command') {
      const cmd = item.command || `/${item.name}`;
      const trimmedAfter = after.trim();
      const fullCmd = trimmedAfter ? `${cmd} ${trimmedAfter}` : cmd;
      elChatInput.value = before.trimEnd() ? `${before.trimEnd()}${after ? ` ${after.trimStart()}` : ''}` : '';
      closeSlashMenu({ keepFocus: false });
      clearActiveSlashSkill();
      clearHostCommandBanner();
      autoResizeInput();
      executeHostCommandJump(fullCmd);
      return;
    }

    const cmdPrefix = `/${item.name} `;
    const needsTrimAfter = after.startsWith(' ') ? after.slice(1) : after;
    elChatInput.value = `${before}${cmdPrefix}${needsTrimAfter}`;
    const nextCursor = before.length + cmdPrefix.length;
    if (typeof elChatInput.setSelectionRange === 'function') {
      elChatInput.setSelectionRange(nextCursor, nextCursor);
    }
    activeSlashSkill = {
      name: item.name,
      command: item.command || `/${item.name}`,
      source: item.source || 'workspace',
      sourceLabel: item.sourceLabel || '',
      pluginName: item.pluginName || '',
    };
    clearHostCommandBanner();
    closeSlashMenu({ keepFocus: true });
    renderComposerSkillBar();
    autoResizeInput();
  }

  function triggerSlashButtonEntry() {
    if (typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId) return;
    if (!elChatInput || !openThreadObj || openThreadObj.archived || !supportsSlashCommands()) return;
    if (slashMenuOpen) {
      closeSlashMenu({ keepFocus: true });
      return;
    }
    const existing = extractSlashTriggerAtCursor(
      elChatInput.value,
      elChatInput.selectionStart,
      elChatInput.selectionEnd,
    );
    if (existing) {
      syncSlashMenuFromInput();
      elChatInput.focus();
      return;
    }
    const val = String(elChatInput.value || '');
    if (!val.trim()) {
      elChatInput.value = '/';
      if (typeof elChatInput.setSelectionRange === 'function') {
        elChatInput.setSelectionRange(1, 1);
      }
    } else {
      const insertText = val.endsWith('\n') ? '/' : '\n/';
      elChatInput.value = `${val}${insertText}`;
      const pos = elChatInput.value.length;
      if (typeof elChatInput.setSelectionRange === 'function') {
        elChatInput.setSelectionRange(pos, pos);
      }
    }
    autoResizeInput();
    syncSlashMenuFromInput();
    elChatInput.focus();
  }

  function isMemoryInputFocused() {
    const active = document.activeElement;
    if (!active) return false;
    return (
      active === elMemEditor ||
      active === elMemTopicId ||
      active === elMemTopicTitle ||
      active === elMemTopicKeywords ||
      active === elMemTopicSummary
    );
  }

  function setMemoryDirty(dirty) {
    memoryEditorDirty = Boolean(dirty);
    if (elMemDirtyPill) {
      elMemDirtyPill.hidden = !memoryEditorDirty;
      if (memoryEditorDirty) elMemDirtyPill.textContent = L().memDirtyTag;
    }
  }

  function clearMemoryError() {
    if (!elMemErr) return;
    elMemErr.hidden = true;
    elMemErr.textContent = '';
  }

  function showMemoryError(msg) {
    if (!elMemErr) return;
    const text = String(msg || '').trim();
    elMemErr.textContent = text;
    elMemErr.hidden = !text;
  }

  function renderMemoryMigrationBanner() {
    if (!elMemMigrateBanner) return;
    const mig = memorySnapshot?.migration || null;
    const show = Boolean(supportsTopicMemory() && mig && mig.needsMigration);
    elMemMigrateBanner.hidden = !show;
    if (!show) return;
    const t = L();
    const legacyId = String(mig.suggestedLegacyTopicId || 'legacy');
    if (elLblMemMigrateTitle) elLblMemMigrateTitle.textContent = t.memMigrateTitle;
    if (elMemMigrateBadge) {
      elMemMigrateBadge.textContent = t.memSizeTag(
        Number(mig.lineCount) || 0,
        Number(mig.byteSize) || 0,
      );
    }
    if (elLblMemMigrateDesc) {
      elLblMemMigrateDesc.textContent = t.memMigrateDesc(Number(mig.lineCount) || 0, legacyId);
    }
    if (elBtnMemSplitCoord) elBtnMemSplitCoord.textContent = t.memMigrateSplitBtn;
    if (elBtnMemArchiveLegacy) elBtnMemArchiveLegacy.textContent = t.memMigrateArchiveBtn(legacyId);
  }

  function isLegacyTopicId(id) {
    const re =
      typeof LEGACY_TOPIC_ID_RE !== 'undefined' ? LEGACY_TOPIC_ID_RE : /^legacy(?:-[a-z0-9]+)*$/i;
    return re.test(String(id || '').trim());
  }

  function hasLegacyTopicSplitCapability() {
    return typeof supportsLegacyTopicSplit === 'function'
      ? supportsLegacyTopicSplit()
      : typeof serverCapabilities !== 'undefined' && serverCapabilities.has('legacy_topic_split');
  }

  function renderMemoryTopicsList({ force = false } = {}) {
    if (!elMemTopicsSection || !elMemTopicsList) return;
    const capOk = supportsTopicMemory();
    elMemTopicsSection.hidden = !capOk;
    if (!capOk) return;

    const t = L();
    const topics = Array.isArray(memorySnapshot?.topics) ? memorySnapshot.topics : [];
    const hasLegacySplitCap = hasLegacyTopicSplitCapability();
    const hasBoundCoord = Boolean(String(lastSnap?.coordinator?.conversationId || '').trim());
    if (elMemTopicsCount) elMemTopicsCount.textContent = topics.length > 0 ? String(topics.length) : '';
    if (elBtnMemNewTopic) elBtnMemNewTopic.textContent = t.memNewTopicBtn;

    const renderKey = JSON.stringify({
      locale: curLocale,
      view: memoryActiveView,
      activeId: memoryActiveTopicId,
      hasLegacySplitCap,
      hasBoundCoord,
      topics: topics.map((x) => [x.id, x.title, x.summary, x.lineCount, x.byteSize, x.keywords]),
    });
    if (!force && renderKey === lastMemoryTopicsKey) return;
    lastMemoryTopicsKey = renderKey;

    if (!topics.length) {
      elMemTopicsList.innerHTML = `<div class="mem-topics-empty">${esc(t.memTopicsEmpty)}</div>`;
      return;
    }

    elMemTopicsList.innerHTML = topics
      .map((topic) => {
        const isActive = memoryActiveView === 'topic' && memoryActiveTopicId === topic.id;
        const sizeLabel = t.memSizeTag(Number(topic.lineCount) || 0, Number(topic.byteSize) || 0);
        const topicIdStr = String(topic.id || '').trim();
        const isLegacyTopic = isLegacyTopicId(topicIdStr);
        const splitBtnHtml =
          isLegacyTopic && hasLegacySplitCap
            ? `<button type="button" class="row-act act-legacy-split" data-action="split-legacy-topic" data-topic-id="${esc(topicIdStr)}" title="${esc(hasBoundCoord ? t.memLegacySplitBtnTip(topicIdStr) : t.memLegacySplitNeedCoordErr)}"${hasBoundCoord ? '' : ' disabled'}>${esc(t.memLegacySplitBtn)}</button>`
            : '';
        const kws = Array.isArray(topic.keywords) ? topic.keywords.slice(0, 4) : [];
        const kwHtml = kws.length
          ? `<div class="mem-topic-kw-row">${kws.map((k) => `<span class="mem-kw-pill" title="${esc(k)}">${esc(k)}</span>`).join('')}</div>`
          : '';
        const sumHtml = topic.summary
          ? `<div class="mem-topic-summary" title="${esc(topic.summary)}">${esc(topic.summary)}</div>`
          : '';
        return `
          <div class="mem-topic-card${isActive ? ' is-active' : ''}" data-topic-id="${esc(topic.id)}">
            <div class="mem-topic-card-top">
              <div class="mem-topic-title-wrap">
                <span class="mem-topic-title" title="${esc(topic.title || topic.id)}">${esc(topic.title || topic.id)}</span>
                <span class="mem-topic-id-pill">${esc(topic.id)}</span>
              </div>
              <div class="mem-topic-acts">
                <span class="mem-size-pill tabular">${esc(sizeLabel)}</span>
                ${splitBtnHtml}
                <button type="button" class="row-act act-danger" data-action="delete-topic" data-topic-id="${esc(topic.id)}">${esc(t.memDeleteTopicBtn)}</button>
              </div>
            </div>
            ${sumHtml}
            ${kwHtml}
          </div>
        `;
      })
      .join('');

    elMemTopicsList.querySelectorAll('.mem-topic-card').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('button[data-action]')) return;
        const tid = card.dataset.topicId || '';
        if (tid) openMemoryTopic(tid);
      });
    });
    elMemTopicsList.querySelectorAll('button[data-action="split-legacy-topic"]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (btn.disabled) return;
        const tid = btn.dataset.topicId || '';
        const topicObj = topics.find((x) => x.id === tid) || { id: tid, title: tid };
        openMemoryActionModal({ mode: 'split_legacy_topic', topic: topicObj, triggerBtn: btn });
      });
    });
    elMemTopicsList.querySelectorAll('button[data-action="delete-topic"]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const tid = btn.dataset.topicId || '';
        const topicObj = topics.find((x) => x.id === tid) || { id: tid, title: tid };
        openMemoryActionModal({ mode: 'delete_topic', topic: topicObj, triggerBtn: btn });
      });
    });
  }

  function renderMemoryUi({ syncInputs = false } = {}) {
    const t = L();
    const capOk = supportsTopicMemory();
    const snap = memorySnapshot || { path: '', content: '', topics: [], budget: null, migration: null };
    const lblMem = document.getElementById('lbl-lib-mem');
    if (lblMem) lblMem.textContent = capOk ? t.memThinIndexTitle : t.libMem;

    const saveBtn = document.getElementById('btn-save-mem');
    if (saveBtn && !saveBtn.disabled) {
      saveBtn.textContent = memoryActiveView === 'index' ? t.libSave : t.memSaveTopicBtn;
    }

    const isTopicView = capOk && (memoryActiveView === 'topic' || memoryActiveView === 'new_topic');
    if (elMemViewBar) elMemViewBar.hidden = !isTopicView;
    if (elMemTopicMetaFields) elMemTopicMetaFields.hidden = !isTopicView;
    if (elBtnMemDelTopic) {
      elBtnMemDelTopic.hidden = !(capOk && memoryActiveView === 'topic' && memoryActiveTopicId);
    }
    if (elMemViewBadge) {
      elMemViewBadge.textContent =
        memoryActiveView === 'new_topic'
          ? t.memNewTopicBadge
          : memoryActiveView === 'topic'
            ? t.memEditingTopicBadge(memoryActiveTopicId)
            : '';
    }

    const pathEl = document.getElementById('mem-path');
    if (memoryActiveView === 'index') {
      const fullPath = snap.path || '';
      const shortPath = fullPath.split(/[\\/]/).slice(-3).join('/');
      if (pathEl) {
        pathEl.textContent = shortPath;
        pathEl.title = fullPath;
      }
      const budget = snap.budget || null;
      if (elMemBudgetBadge) {
        if (capOk && budget && (budget.lineCount > 0 || budget.byteSize > 0)) {
          elMemBudgetBadge.hidden = false;
          elMemBudgetBadge.textContent = t.memSizeTag(budget.lineCount, budget.byteSize);
          elMemBudgetBadge.classList.toggle('is-warn', Boolean(budget.overBudget));
        } else {
          elMemBudgetBadge.hidden = true;
        }
      }
      if (elMemBudgetWarn) {
        const showWarn = Boolean(capOk && budget?.overBudget && !snap.migration?.needsMigration);
        elMemBudgetWarn.hidden = !showWarn;
        elMemBudgetWarn.textContent = showWarn
          ? t.memBudgetWarnText(
              budget.lineCount,
              budget.softMaxLines || 60,
              budget.byteSize,
              budget.softMaxBytes || 4096,
            )
          : '';
      }
      if (syncInputs && elMemEditor) {
        elMemEditor.value = snap.content || '';
        setMemoryDirty(false);
      }
    } else if (memoryActiveView === 'topic') {
      const topicRec = memoryActiveTopicData || null;
      const relPath = topicRec?.relativePath || `.agents/memory/${memoryActiveTopicId}.md`;
      if (pathEl) {
        pathEl.textContent = relPath;
        pathEl.title = topicRec?.path || relPath;
      }
      if (elMemBudgetBadge) {
        if (topicRec) {
          elMemBudgetBadge.hidden = false;
          elMemBudgetBadge.classList.remove('is-warn');
          elMemBudgetBadge.textContent = t.memSizeTag(
            Number(topicRec.lineCount) || 0,
            Number(topicRec.byteSize) || 0,
          );
        } else {
          elMemBudgetBadge.hidden = true;
        }
      }
      if (elMemBudgetWarn) elMemBudgetWarn.hidden = true;
      if (elMemTopicId) elMemTopicId.readOnly = true;
      if (syncInputs && topicRec) {
        if (elMemTopicId) elMemTopicId.value = topicRec.id || memoryActiveTopicId;
        if (elMemTopicTitle) elMemTopicTitle.value = topicRec.title || '';
        if (elMemTopicKeywords) {
          elMemTopicKeywords.value = Array.isArray(topicRec.keywords)
            ? topicRec.keywords.join(', ')
            : '';
        }
        if (elMemTopicSummary) elMemTopicSummary.value = topicRec.summary || '';
        if (elMemEditor) elMemEditor.value = topicRec.content || '';
        setMemoryDirty(false);
      }
    } else if (memoryActiveView === 'new_topic') {
      if (pathEl) {
        pathEl.textContent = '.agents/memory/<topic>.md';
        pathEl.title = '.agents/memory/<topic>.md';
      }
      if (elMemBudgetBadge) elMemBudgetBadge.hidden = true;
      if (elMemBudgetWarn) elMemBudgetWarn.hidden = true;
      if (elMemTopicId) elMemTopicId.readOnly = false;
      if (syncInputs) {
        if (elMemTopicId) elMemTopicId.value = '';
        if (elMemTopicTitle) elMemTopicTitle.value = '';
        if (elMemTopicKeywords) elMemTopicKeywords.value = '';
        if (elMemTopicSummary) elMemTopicSummary.value = '';
        if (elMemEditor) elMemEditor.value = '';
        setMemoryDirty(false);
      }
    }

    renderMemoryMigrationBanner();
    renderMemoryTopicsList();
  }

  function switchToThinIndexView({ forceSync = true } = {}) {
    memoryActiveView = 'index';
    memoryActiveTopicId = '';
    memoryActiveTopicData = null;
    clearMemoryError();
    lastMemoryTopicsKey = '';
    renderMemoryUi({ syncInputs: forceSync });
  }

  function openNewMemoryTopic() {
    if (!supportsTopicMemory()) {
      flashToast(L().memUnsupportedErr, 'warn', 4200);
      return;
    }
    memoryActiveView = 'new_topic';
    memoryActiveTopicId = '';
    memoryActiveTopicData = null;
    clearMemoryError();
    lastMemoryTopicsKey = '';
    renderMemoryUi({ syncInputs: true });
    if (elMemTopicId) elMemTopicId.focus();
  }

  async function openMemoryTopic(topicId) {
    if (!supportsTopicMemory()) {
      flashToast(L().memUnsupportedErr, 'warn', 4200);
      return;
    }
    const cleanId = String(topicId || '').trim();
    if (!cleanId) return;
    clearMemoryError();
    memoryActiveView = 'topic';
    memoryActiveTopicId = cleanId;
    lastMemoryTopicsKey = '';
    renderMemoryUi({ syncInputs: false });
    try {
      await syncHostConversationScope();
      const qs = new URLSearchParams(buildScopePayload({ topic: cleanId }));
      const { data } = await fetchJsonWithTimeout(
        `/api/memory?${qs}`,
        { method: 'GET' },
        { timeoutMs: API_READ_TIMEOUT_MS },
      );
      if (data?.locale) applyLocale(data.locale);
      inspectServerInfo(data);
      if (data?.ok && data.topic) {
        memoryActiveTopicData = data.topic;
        if (memorySnapshot) {
          memorySnapshot = {
            ...memorySnapshot,
            topics: Array.isArray(data.topics) ? data.topics : memorySnapshot.topics,
            budget: data.budget || memorySnapshot.budget,
            migration: data.migration || memorySnapshot.migration,
          };
        }
        renderMemoryUi({ syncInputs: true });
      } else if (data?.error) {
        showMemoryError(data.error);
      }
    } catch (err) {
      showMemoryError(err?.message || L().memSaveErrToast);
    }
  }

  function openMemoryActionModal({ mode, topic = null, triggerBtn = null } = {}) {
    if (!supportsTopicMemory()) {
      flashToast(L().memUnsupportedErr, 'warn', 4200);
      return;
    }
    if (typeof resetExtraModalBoxes === 'function') resetExtraModalBoxes();
    if (mode === 'split_legacy_topic') {
      if (!hasLegacyTopicSplitCapability()) {
        flashToast(L().memLegacySplitUnsupportedErr, 'warn', 4200);
        return;
      }
      const hasBoundCoord = Boolean(String(lastSnap?.coordinator?.conversationId || '').trim());
      if (!hasBoundCoord) {
        flashToast(L().memLegacySplitNeedCoordErr, 'warn', 4200);
        return;
      }
    }
    const t = L();
    const mig = memorySnapshot?.migration || null;
    const legacyId = String(mig?.suggestedLegacyTopicId || 'legacy');

    const lockedCoordinatorId =
      mode === 'split_legacy_topic' || mode === 'split_memory_coord'
        ? String(lastSnap?.coordinator?.conversationId || '').trim()
        : '';

    activeModalCtx = {
      mode,
      topic,
      legacyId,
      coordinatorId: lockedCoordinatorId,
      triggerBtn,
      busy: false,
      onDone: null,
    };

    elModalClose.title = t.closeTip;
    elModalCancel.textContent = t.fCancel;
    elModalRemoveRow.hidden = true;
    elModalBranchRow.hidden = true;
    elModalForceRow.hidden = true;
    elModalErr.hidden = true;
    elModalErr.textContent = '';

    if (mode === 'delete_topic') {
      const tid = String(topic?.id || '').trim();
      elModalTitle.textContent = t.memModalDelTitle;
      elModalThread.textContent = topic?.title ? `${topic.title} (${tid})` : tid;
      elModalWtInfo.innerHTML = `<span class="pt-modal-path">${esc(`.agents/memory/${tid}.md`)}</span>`;
      elModalWarn.hidden = false;
      elModalWarn.textContent = t.memModalDelWarn(tid);
    } else if (mode === 'archive_legacy_memory') {
      elModalTitle.textContent = t.memModalArchiveTitle;
      elModalThread.textContent = `project-memory.md -> .agents/memory/${legacyId}.md`;
      elModalWtInfo.innerHTML = mig
        ? `<span class="wt-pill">${esc(t.memSizeTag(Number(mig.lineCount) || 0, Number(mig.byteSize) || 0))}</span>`
        : '';
      elModalWarn.hidden = false;
      elModalWarn.textContent = t.memModalArchiveWarn(legacyId);
    } else if (mode === 'split_legacy_topic') {
      const tid = String(topic?.id || '').trim();
      const topicTitle = String(topic?.title || '').trim();
      const relPath = String(topic?.relativePath || `.agents/memory/${tid}.md`).trim();
      const coordTitle = String(lastSnap?.coordinator?.title || t.kickerCoord).trim();
      const hasTopicMetrics =
        topic && (Number(topic.lineCount) > 0 || Number(topic.byteSize) > 0);
      elModalTitle.textContent = t.memModalLegacySplitTitle;
      elModalThread.innerHTML = esc(topicTitle ? `${topicTitle} (${tid})` : tid);
      elModalWtInfo.innerHTML = [
        `<span class="pt-modal-path">${esc(relPath)}</span>`,
        `<span class="wt-pill">${esc(coordTitle)}</span>`,
        hasTopicMetrics
          ? `<span class="wt-pill">${esc(t.memSizeTag(Number(topic.lineCount) || 0, Number(topic.byteSize) || 0))}</span>`
          : '',
      ]
        .filter(Boolean)
        .join('');
      elModalWarn.hidden = false;
      elModalWarn.textContent = t.memModalLegacySplitWarn(tid);
    } else {
      elModalTitle.textContent = t.memModalSplitTitle;
      const coordTitle = lastSnap?.coordinator?.title || t.kickerCoord;
      elModalThread.textContent = coordTitle;
      elModalWtInfo.innerHTML = mig
        ? `<span class="wt-pill">${esc(t.memSizeTag(Number(mig.lineCount) || 0, Number(mig.byteSize) || 0))}</span>`
        : '';
      elModalWarn.hidden = false;
      elModalWarn.textContent = t.memModalSplitWarn;
    }

    elModalConfirm.disabled = false;
    elModalCancel.disabled = false;
    elModalClose.disabled = false;
    syncModalConfirmButton();
    elModalBackdrop.hidden = false;
    (mode === 'delete_topic' ? elModalCancel : elModalConfirm).focus();
  }

  async function loadMemory(opts = {}) {
    const forceSyncEditor = Boolean(opts && opts.forceSyncEditor);
    try {
      await syncHostConversationScope();
      const qs = new URLSearchParams(buildScopePayload());
      const url = `/api/memory?${qs}`;
      const { data } = await fetchJsonWithTimeout(
        url,
        { method: 'GET' },
        { timeoutMs: API_READ_TIMEOUT_MS },
      );
      if (data.locale) applyLocale(data.locale);
      inspectServerInfo(data);
      if (data.ok) {
        memorySnapshot = data;
        const canOverwriteDraft =
          forceSyncEditor || (!memoryEditorDirty && !memoryImeComposing && !isMemoryInputFocused());
        if (memoryActiveView === 'topic' && memoryActiveTopicId && canOverwriteDraft) {
          const stillExists = (data.topics || []).some((x) => x.id === memoryActiveTopicId);
          if (stillExists) {
            await openMemoryTopic(memoryActiveTopicId);
            return;
          }
          memoryActiveView = 'index';
          memoryActiveTopicId = '';
          memoryActiveTopicData = null;
        }
        renderMemoryUi({ syncInputs: memoryActiveView === 'index' && canOverwriteDraft });
      }
    } catch {
      // Ignore transient errors
    }
  }

  async function refreshBoard(force = false) {
    if (isPanelHidden() && !force) return;
    const isDetailOpen = Boolean(
      openThreadId || (typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId),
    );
    const isSettingsActive = Boolean(typeof settingsScreenOpen !== 'undefined' && settingsScreenOpen);
    if (
      !force &&
      (isDetailOpen || isSettingsActive) &&
      lastBoardRefreshAt > 0 &&
      Date.now() - lastBoardRefreshAt < BOARD_POLL_WHILE_THREAD_OPEN_MS
    ) {
      return;
    }
    if (boardRefreshInFlight) {
      if (force) boardRefreshQueuedForce = true;
      return;
    }
    boardRefreshInFlight = true;
    const reqEpoch = scopeEpoch;
    try {
      const convChanged = await syncHostConversationScope();
      if (reqEpoch !== scopeEpoch) return;
      const wantLegacyArchived = Boolean(lastSnap?.serverInfo && !supportsCompactStatePayload());
      const qs = new URLSearchParams(
        buildScopePayload({
          includeArchived: wantLegacyArchived ? '1' : '0',
          compact: '1',
          allWorkspaces: '0',
        }),
      );
      const url = `/api/state?${qs}`;
      const { data } = await fetchJsonWithTimeout(
        url,
        { method: 'GET' },
        { timeoutMs: API_READ_TIMEOUT_MS },
      );
      if (reqEpoch !== scopeEpoch) return;
      if (data.locale) applyLocale(data.locale);
      inspectServerInfo(data, { fromState: true });
      if (data.error) {
        setLiveStatus(false);
        if (!lastSnap && typeof renderBoardInitErrorCard === 'function') {
          renderBoardInitErrorCard(data.message || data.error || '');
        }
        return;
      }
      if (typeof clearBoardInitErrorCard === 'function') {
        clearBoardInitErrorCard();
      }
      const prevLiveOk = isLiveOk;
      setLiveStatus(true);
      clearExpiredToastOnRecovery({ prevLiveOk });

      if (
        !String(workspace || '').trim() &&
        data.projectId &&
        data.projectId !== 'outside-of-project' &&
        !hostProjectId
      ) {
        hostProjectId = String(data.projectId).trim();
      }

      const nextScopeKey = String(data.scopeKey || '');
      const scopeChanged = activeScopeKey !== null && nextScopeKey !== activeScopeKey;
      const prevCoordId = String(lastSnap?.coordinator?.conversationId || '');
      const nextCoordId = String(data.coordinator?.conversationId || '');
      const coordChanged = Boolean(lastSnap && nextCoordId !== prevCoordId);
      activeScopeKey = nextScopeKey;
      lastSnap = data;
      lastSnapScopeEpoch = reqEpoch;

      const nextCoordTurnStamp = String(
        data.coordinatorTurnStamp ||
          (data.coordinator?.conversationId
            ? `${data.coordinator.conversationId}|${Number(data.coordinator.lastStepCount) || 0}`
            : ''),
      );
      const coordTurnChanged = Boolean(
        nextCoordTurnStamp &&
          lastCoordinatorTurnStamp &&
          nextCoordTurnStamp !== lastCoordinatorTurnStamp,
      );
      if (nextCoordTurnStamp) {
        lastCoordinatorTurnStamp = nextCoordTurnStamp;
      } else if (scopeChanged || convChanged || coordChanged) {
        lastCoordinatorTurnStamp = '';
      }

      if (scopeChanged || convChanged || coordChanged) {
        lastBoardKey = '';
        if (scopeChanged) {
          if (typeof archivedFilterMode !== 'undefined') archivedFilterMode = 'all';
          if (typeof syncArchivedFilterBar === 'function') syncArchivedFilterBar(0, 0, 'all');
          expandedCustomDecisionIds.clear();
          decisionCustomDrafts.clear();
          decisionImeComposingIds.clear();
          deferredDecisionsList = null;
          lastDecisionsRenderKey = '';
          if (typeof expandedUserMsgIds !== 'undefined') expandedUserMsgIds.clear();
          if (typeof pendingModelByThread !== 'undefined') pendingModelByThread.clear();
          if (typeof cachedArchivedThreads !== 'undefined') cachedArchivedThreads = [];
          if (typeof cachedArchivedScopeKey !== 'undefined') cachedArchivedScopeKey = '';
          if (typeof cachedArchivedDigest !== 'undefined') cachedArchivedDigest = '';
          if (typeof cachedArchivedLoaded !== 'undefined') cachedArchivedLoaded = false;
          if (typeof lastArchivedRenderKey !== 'undefined') lastArchivedRenderKey = '';
          if (typeof lastLibWtRenderKey !== 'undefined') lastLibWtRenderKey = '';
          if (typeof lastBoardHeaderKey !== 'undefined') lastBoardHeaderKey = '';
          if (typeof lastOverviewTopRenderKey !== 'undefined') lastOverviewTopRenderKey = '';
          if (typeof lastThreadsCardsRenderKey !== 'undefined') lastThreadsCardsRenderKey = '';
          if (typeof threadsCardsDirty !== 'undefined') threadsCardsDirty = true;
          if (typeof threadsCardsRenderedExpanded !== 'undefined') {
            threadsCardsRenderedExpanded = false;
          }
          if (typeof archivedVisibleLimit !== 'undefined') {
            archivedVisibleLimit = typeof ARCHIVED_PAGE_SIZE === 'number' ? ARCHIVED_PAGE_SIZE : 40;
          }
          if (typeof lastRelTimeRefreshAt !== 'undefined') lastRelTimeRefreshAt = 0;
          if (typeof dispatchModelSelectDirty !== 'undefined') dispatchModelSelectDirty = true;
          if (typeof lastDispatchModelSelectKey !== 'undefined') lastDispatchModelSelectKey = '';
          memoryActiveView = 'index';
          memoryActiveTopicId = '';
          memoryActiveTopicData = null;
          memorySnapshot = null;
          memoryImeComposing = false;
          setMemoryDirty(false);
          lastMemoryTopicsKey = '';
          if (activeModalCtx && activeModalCtx.mode !== 'plugin_update') {
            closePtModal(true);
          }
          clearToast({ target: 'board' });
          if (typeof resetExternalCodexState === 'function') {
            resetExternalCodexState({ closePreview: true });
          }
        } else if (convChanged) {
          clearToast({ target: 'board', onlyTone: 'err' });
        }
        if (scopeChanged || convChanged) {
          lastHasGitRepo = null;
          manualPopoutConvId = '';
          threadOpenState.clear();
          if (currentTab === 'library') {
            loadMemory({ forceSyncEditor: scopeChanged });
          }
        }
      }

      if (typeof pruneThreadUiCaches === 'function') pruneThreadUiCaches(data);

      const drawerOpen = Boolean(elDrawer && elDrawer.classList?.contains('open'));
      const mustRefreshSettingsNow =
        scopeChanged ||
        convChanged ||
        coordChanged ||
        !loadedSettingsData ||
        nextScopeKey !== String(loadedSettingsData.scopeKey || '');
      if (coordTurnChanged || coordChanged) {
        settingsNeedsRefresh = true;
      }
      if (mustRefreshSettingsNow) {
        const crossProjectSwitch = Boolean(
          scopeChanged ||
            (loadedSettingsData?.scopeKey &&
              nextScopeKey &&
              nextScopeKey !== String(loadedSettingsData.scopeKey || '')),
        );
        if (crossProjectSwitch) {
          if (typeof settingsDirtyByUser !== 'undefined') settingsDirtyByUser = false;
          if (typeof wdDirtyByUser !== 'undefined') wdDirtyByUser = false;
          if (typeof codexDirtyByUser !== 'undefined') codexDirtyByUser = false;
          if (typeof resetSettingsRowDrafts === 'function') resetSettingsRowDrafts('project');
        }
        if (coordChanged) loadedSettingsData = null;
        loadSettingsData({
          syncInputs:
            settingsScreenOpen &&
            (crossProjectSwitch || (!settingsDirtyByUser && !isSettingsDraftDirty())),
        });
      } else if (
        settingsNeedsRefresh &&
        (settingsScreenOpen || drawerOpen) &&
        Date.now() - lastSettingsAutoLoadAt >= SETTINGS_AUTO_REFRESH_MIN_MS
      ) {
        loadSettingsData({
          syncInputs: settingsScreenOpen && !settingsDirtyByUser && !isSettingsDraftDirty(),
        });
      }

      // Immediately close any open thread drawer that does not belong to the active project scope
      const isOpenInActiveSnap = (data.threads || []).some((x) => x.threadId === openThreadId);
      const isOpenArchivedInSameScope = Boolean(
        openThreadId &&
          !scopeChanged &&
          ((typeof cachedArchivedThreads !== 'undefined' &&
            cachedArchivedScopeKey === nextScopeKey &&
            cachedArchivedThreads.some((x) => x.threadId === openThreadId)) ||
            (openThreadObj?.threadId === openThreadId &&
              openThreadObj?.archived &&
              Number(data.archivedCount) > 0)),
      );
      if (
        openThreadId &&
        !(typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId) &&
        !isOpenInActiveSnap &&
        !isOpenArchivedInSameScope
      ) {
        abortOpenThreadRequest();
        closeModelMenu({ restoreHeader: false });
        openThreadId = '';
        openThreadObj = null;
        openThreadEpochRetryCount = 0;
        lastThreadStamp = '';
        lastRenderedItems = null;
        openTraceIds.clear();
        closedLiveTraceIds.clear();
        openSubDetailIds.clear();
        if (typeof expandedUserMsgIds !== 'undefined') expandedUserMsgIds.clear();
        if (typeof threadVisibleCount !== 'undefined') {
          threadVisibleCount =
            typeof THREAD_HISTORY_PAGE_SIZE === 'number' ? THREAD_HISTORY_PAGE_SIZE : 40;
        }
        elThreadScreen.hidden = true;
        elBoardScreen.hidden = false;
      }

      const sanitizeThreadForBoardKey = (th) => {
        if (!th || typeof th !== 'object') return th;
        const d = th.duration;
        if (
          !th.archived &&
          d &&
          typeof d === 'object' &&
          typeof parseDurationEpochMs === 'function' &&
          Number.isFinite(parseDurationEpochMs(d.activeRunStartedAt))
        ) {
          return {
            ...th,
            duration: {
              completedMs: Math.max(0, Number(d.completedMs) || 0),
              activeRunStartedAt: d.activeRunStartedAt,
              turns: Math.max(0, Number(d.turns) || 0),
              source: d.source || '',
            },
          };
        }
        return th;
      };
      const nextArchivedCount = Number.isFinite(Number(data.archivedCount))
        ? Number(data.archivedCount)
        : (data.threads || []).filter((x) => x && x.archived).length;
      const nextArchivedDigest = String(data.archivedDigest || '');
      const key = JSON.stringify({
        locale: curLocale,
        scopeKey: nextScopeKey,
        hostConvId: getHostConvId(),
        manualPopoutConvId,
        hasGitRepo: Boolean(data.hasGitRepo),
        projectName: data.projectName || '',
        workspaceName: data.workspaceName || '',
        workspacePath: data.workspacePath || '',
        scopeTitle: data.scopeTitle || '',
        projectLabel: data.projectLabel || '',
        sortMode,
        archivedFilterMode: typeof archivedFilterMode !== 'undefined' ? archivedFilterMode : 'all',
        decisionsPanelCollapsed,
        archivedCount: nextArchivedCount,
        archivedDigest: nextArchivedDigest,
        coordinator: data.coordinator,
        threads: (data.threads || []).map(sanitizeThreadForBoardKey),
        decisions: data.decisions || [],
        watchdog: data.watchdog || null,
        batchArchiveCapable: supportsBatchArchiveWorktrees(),
        migrationTransitionCapable:
          typeof supportsMigrationTransitionNotice === 'function' &&
          supportsMigrationTransitionNotice(),
        migrationNotice: data.migrationNotice
          ? {
              visible: Boolean(data.migrationNotice.visible),
              dismissed: Boolean(data.migrationNotice.dismissed),
              activeCoordinatorIsLegacy: Boolean(data.migrationNotice.activeCoordinatorIsLegacy),
              scopeKey: String(data.migrationNotice.scopeKey || ''),
              coordinatorId: String(data.migrationNotice.coordinatorId || ''),
            }
          : null,
        archivableWorktreeSig: getArchivableWorktreeThreads(data.threads || [], data)
          .map((x) => x.threadId)
          .join(','),
      });
      if (!force && !scopeChanged && !convChanged && key === lastBoardKey) {
        lastSnap = data;
        if (
          typeof currentTab !== 'undefined' &&
          currentTab === 'threads' &&
          typeof threadsCardsDirty !== 'undefined' &&
          threadsCardsDirty &&
          !(typeof threadsSectionCollapsed !== 'undefined' && threadsSectionCollapsed)
        ) {
          renderBoard(data);
        } else {
          if (typeof refreshLiveThreadDurations === 'function') {
            refreshLiveThreadDurations();
          }
          if (typeof syncLiveDurationTimer === 'function') {
            syncLiveDurationTimer(data);
          }
          const relMinMs =
            typeof REL_TIME_REFRESH_MIN_MS === 'number' ? REL_TIME_REFRESH_MIN_MS : 15_000;
          if (
            typeof refreshRelativeTimeElements === 'function' &&
            Date.now() - (typeof lastRelTimeRefreshAt !== 'undefined' ? lastRelTimeRefreshAt : 0) >=
              relMinMs
          ) {
            refreshRelativeTimeElements(null, Date.now());
          }
        }
      } else {
        lastBoardKey = key;
        renderBoard(data);
      }

      if (
        currentTab === 'archived' &&
        typeof supportsCompactStatePayload === 'function' &&
        supportsCompactStatePayload() &&
        nextScopeKey &&
        (typeof cachedArchivedLoaded === 'undefined' ||
          !cachedArchivedLoaded ||
          cachedArchivedScopeKey !== nextScopeKey ||
          cachedArchivedDigest !== nextArchivedDigest)
      ) {
        if (nextArchivedCount === 0) {
          if (typeof cachedArchivedThreads !== 'undefined') cachedArchivedThreads = [];
          if (typeof cachedArchivedScopeKey !== 'undefined') cachedArchivedScopeKey = nextScopeKey;
          if (typeof cachedArchivedDigest !== 'undefined') cachedArchivedDigest = nextArchivedDigest;
          if (typeof cachedArchivedLoaded !== 'undefined') cachedArchivedLoaded = true;
          if (typeof renderArchivedPane === 'function') {
            renderArchivedPane([], 0, data);
          }
        } else if (typeof loadArchivedThreads === 'function') {
          loadArchivedThreads({ scopeKey: nextScopeKey, expectedDigest: nextArchivedDigest });
        }
      }
    } catch (err) {
      setLiveStatus(false);
      if (!lastSnap && typeof renderBoardInitErrorCard === 'function') {
        renderBoardInitErrorCard(err?.message || '');
      }
    } finally {
      boardRefreshInFlight = false;
      lastBoardRefreshAt = Date.now();
      if (boardRefreshQueuedForce) {
        boardRefreshQueuedForce = false;
        Promise.resolve().then(() => refreshBoard(true));
      }
    }
  }

  function pruneThreadUiCaches(snap) {
    const activeIds = new Set(
      (Array.isArray(snap?.threads) ? snap.threads : [])
        .filter((x) => x && !x.archived && x.threadId)
        .map((x) => x.threadId),
    );
    const keepOpenId = typeof openThreadId !== 'undefined' ? String(openThreadId || '').trim() : '';
    if (typeof threadOpenState !== 'undefined') {
      for (const tid of [...threadOpenState.keys()]) {
        if (!activeIds.has(tid) && (!keepOpenId || tid !== keepOpenId)) {
          threadOpenState.delete(tid);
        }
      }
    }
    if (typeof pendingModelByThread !== 'undefined') {
      for (const tid of [...pendingModelByThread.keys()]) {
        if (!activeIds.has(tid) && (!keepOpenId || tid !== keepOpenId)) {
          pendingModelByThread.delete(tid);
        }
      }
    }
  }

  async function loadArchivedThreads({ scopeKey = '', expectedDigest = '' } = {}) {
    if (typeof archivedLoadInFlight !== 'undefined' && archivedLoadInFlight) return;
    if (typeof archivedLoadInFlight !== 'undefined') archivedLoadInFlight = true;
    const reqEpoch = scopeEpoch;
    try {
      const qs = new URLSearchParams(
        buildScopePayload({
          archivedOnly: '1',
          compact: '1',
          allWorkspaces: '0',
        }),
      );
      const { data } = await fetchJsonWithTimeout(
        `/api/state?${qs}`,
        { method: 'GET' },
        { timeoutMs: API_READ_TIMEOUT_MS },
      );
      if (reqEpoch !== scopeEpoch) return;
      if (!data || data.error) return;
      const list = Array.isArray(data.archivedThreads)
        ? data.archivedThreads
        : Array.isArray(data.threads)
          ? data.threads.filter((x) => x && x.archived)
          : [];
      const resolvedKey = String(data.scopeKey || scopeKey || activeScopeKey || '');
      if (typeof cachedArchivedThreads !== 'undefined') cachedArchivedThreads = list;
      if (typeof cachedArchivedScopeKey !== 'undefined') cachedArchivedScopeKey = resolvedKey;
      if (typeof cachedArchivedDigest !== 'undefined') {
        cachedArchivedDigest = String(data.archivedDigest || expectedDigest || '');
      }
      if (typeof cachedArchivedLoaded !== 'undefined') cachedArchivedLoaded = true;
      if (typeof lastArchivedRenderKey !== 'undefined') lastArchivedRenderKey = '';
      if (lastSnap && String(lastSnap.scopeKey || '') === resolvedKey) {
        if (Number.isFinite(Number(data.archivedCount))) {
          lastSnap.archivedCount = Number(data.archivedCount);
        }
        if (data.archivedDigest) {
          lastSnap.archivedDigest = data.archivedDigest;
        }
      }
      if (currentTab === 'archived' && typeof renderArchivedPane === 'function') {
        renderArchivedPane(
          list,
          Number.isFinite(Number(data.archivedCount)) ? Number(data.archivedCount) : list.length,
          lastSnap || data,
        );
      }
    } catch {
      // Ignore transient errors on optional archived fetch; next poll/tab click retries
    } finally {
      if (typeof archivedLoadInFlight !== 'undefined') archivedLoadInFlight = false;
    }
  }

  function setDrawerOpen(open) {
    elDrawer.classList.toggle('open', open);
    elNewBtn.classList.toggle('active', open);
    document.getElementById('dispatch-msg').textContent = '';
    if (open) {
      if (currentTab !== 'threads') {
        if (typeof switchBoardTab === 'function') switchBoardTab('threads');
        else document.getElementById('tab-threads').click();
      }
      dispatchEngineOverride = '';
      populateDispatchModelSelect({ onlyIfChanged: true });
      loadSelectableModels(false);
      loadSettingsData();
      if (supportsCodexEngine() && typeof loadCodexProbe === 'function') {
        loadCodexProbe(false);
      }
      document.getElementById('f-title').focus();
    }
  }

  // ---------- UI Event Bindings ----------
  function switchBoardTab(nextTab) {
    const targetTab = nextTab === 'library' || nextTab === 'archived' ? nextTab : 'threads';
    document.querySelectorAll('.nav-tab').forEach((b) => {
      const isAct = b.dataset?.tab === targetTab;
      b.classList.toggle('active', isAct);
      b.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
    currentTab = targetTab;
    const threadsPane = document.getElementById('threads-pane');
    const libraryPane = document.getElementById('library-pane');
    const archivedPane = document.getElementById('archived-pane');
    if (threadsPane) threadsPane.hidden = currentTab !== 'threads';
    if (libraryPane) libraryPane.hidden = currentTab !== 'library';
    if (archivedPane) archivedPane.hidden = currentTab !== 'archived';
    if (currentTab !== 'threads' && elDrawer && elDrawer.classList?.contains?.('open')) {
      elDrawer.classList.remove('open');
      if (elNewBtn) elNewBtn.classList.remove('active');
    }
    if (typeof syncLiveDurationTimer === 'function') syncLiveDurationTimer();
    if (currentTab === 'library') {
      loadMemory();
      refreshBoard(true);
    } else if (currentTab === 'archived') {
      const snapScopeKey = String(lastSnap?.scopeKey || activeScopeKey || '');
      const snapDigest = String(lastSnap?.archivedDigest || '');
      const archLoadedFresh =
        cachedArchivedLoaded &&
        cachedArchivedScopeKey === snapScopeKey &&
        cachedArchivedDigest === snapDigest;
      if (!supportsCompactStatePayload()) {
        if (lastSnap) {
          const inlineArch = (lastSnap.threads || []).filter((x) => x && x.archived);
          if (typeof renderArchivedPane === 'function') {
            renderArchivedPane(inlineArch, inlineArch.length, lastSnap);
          }
        } else {
          refreshBoard(true);
        }
      } else if (archLoadedFresh) {
        const totalArch = Number.isFinite(Number(lastSnap?.archivedCount))
          ? Number(lastSnap.archivedCount)
          : cachedArchivedThreads.length;
        if (typeof renderArchivedPane === 'function') {
          renderArchivedPane(cachedArchivedThreads, totalArch, lastSnap);
        }
        if (typeof refreshRelativeTimeElements === 'function') {
          refreshRelativeTimeElements(document.getElementById('archived-list'));
        }
      } else if (snapScopeKey) {
        if (Number(lastSnap?.archivedCount) === 0) {
          cachedArchivedThreads = [];
          cachedArchivedScopeKey = snapScopeKey;
          cachedArchivedDigest = snapDigest;
          cachedArchivedLoaded = true;
          renderArchivedPane([], 0, lastSnap);
        } else {
          loadArchivedThreads({ scopeKey: snapScopeKey, expectedDigest: snapDigest });
        }
      } else {
        refreshBoard(true);
      }
    } else {
      const cardsEl = document.getElementById('threads-cards');
      const cardsEmpty = !cardsEl || !(cardsEl.children?.length || cardsEl.innerHTML);
      if (lastSnap && ((typeof threadsCardsDirty !== 'undefined' && threadsCardsDirty) || cardsEmpty)) {
        renderBoard(lastSnap);
      } else if (typeof refreshRelativeTimeElements === 'function') {
        refreshRelativeTimeElements();
      }
      refreshBoard(true);
    }
  }

  document.querySelectorAll('.nav-tab').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      switchBoardTab(tabBtn.dataset?.tab || 'threads');
    });
  });

  // 3 Quick "Back to Coordinator" Entry Points (#22)
  elBtnOpenCoord.addEventListener('click', jumpToCoordinator);
  elBtnCardCoord.addEventListener('click', (e) => {
    e.stopPropagation();
    jumpToCoordinator();
  });
  if (elBtnRebindCoord) {
    elBtnRebindCoord.addEventListener('click', (e) => {
      e.stopPropagation();
      openRebindCoordinatorModal(elBtnRebindCoord);
    });
  }
  elGoalCard.addEventListener('click', (e) => {
    if (
      e.target.closest('#btn-sort') ||
      e.target.closest('#btn-card-coord') ||
      e.target.closest('#btn-rebind-coord') ||
      e.target.closest('#btn-watchdog-patrol')
    ) {
      return;
    }
    if (getCoordinatorUiState().goalCardClickable) {
      jumpToCoordinator();
    }
  });
  elBtnChatCoord.addEventListener('click', jumpToCoordinator);

  document.getElementById('btn-sort').addEventListener('click', (e) => {
    e.stopPropagation();
    sortMode = sortMode === 'priority' ? 'recent' : 'priority';
    if (lastSnap) renderBoard(lastSnap);
  });

  bindArchivedFilterEvents(document);

  document.getElementById('btn-back').addEventListener('click', closeThreadDrawer);

  document.getElementById('btn-sync-coord').addEventListener('click', async (ev) => {
    if (!openThreadObj) return;
    const btn = ev.currentTarget;
    btn.disabled = true;
    btn.textContent = L().syncing;
    try {
      const res = await postApi(
        '/api/thread_sync_coord',
        '/api/thread_sync_coord_get',
        buildScopePayload({ threadId: openThreadObj.threadId }, { stripUnmatchedHostConv: true }),
        { timeoutMs: 0, allowGetFallback: false },
      );
      btn.textContent = res.ok && res.synced ? L().syncedOk : L().syncNone;
    } catch {
      btn.textContent = L().syncErr;
    }
    setTimeout(() => {
      btn.textContent = L().syncCoord;
      btn.disabled = false;
    }, 1600);
  });

  document.getElementById('btn-popout-cur').addEventListener('click', () => {
    if (openThreadObj?.conversationId && canOpenThreadInMain(openThreadObj)) {
      popoutToMainCanvas(openThreadObj.conversationId);
    }
  });

  const btnCopyCodexResume = document.getElementById('btn-copy-codex-resume');
  if (btnCopyCodexResume) {
    btnCopyCodexResume.addEventListener('click', () => {
      const sid = String(
        (typeof openExternalCodexSessionObj !== 'undefined' && openExternalCodexSessionObj?.sessionId) ||
          openThreadObj?.codex?.sessionId ||
          btnCopyCodexResume.dataset?.sessionId ||
          '',
      ).trim();
      const t = L();
      if (!SAFE_CODEX_SESSION_ID_RE.test(sid)) {
        flashToast(t.codexResumeMissingToast, 'warn', 3000);
        return;
      }
      copyText(`codex resume ${sid}`, t.codexResumeCopiedToast);
    });
  }

  document.getElementById('btn-archive-cur').addEventListener('click', () => {
    if (!openThreadObj) return;
    requestArchiveThread(openThreadObj, {
      triggerBtn: document.getElementById('btn-archive-cur'),
      onArchived: () => {
        closeThreadDrawer();
      },
    });
  });

  document.getElementById('btn-clean-wt-cur').addEventListener('click', () => {
    if (!openThreadObj || !openThreadObj.worktreePath) return;
    requestCleanWorktree(openThreadObj, {
      triggerBtn: document.getElementById('btn-clean-wt-cur'),
      onCleaned: async () => {
        if (openThreadId) {
          lastThreadStamp = '';
          await refreshOpenThread(false, false);
        }
      },
    });
  });

  if (elBtnExtDetailRefresh) {
    elBtnExtDetailRefresh.addEventListener('click', () => {
      if (typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId) {
        refreshOpenExternalCodexSession({ forceBottom: false });
      }
    });
  }

  if (typeof elBtnExtArchiveCur !== 'undefined' && elBtnExtArchiveCur) {
    elBtnExtArchiveCur.addEventListener('click', () => {
      if (typeof openExternalCodexSessionId === 'undefined' || !openExternalCodexSessionId) return;
      if (typeof supportsExternalCodexArchive !== 'function' || !supportsExternalCodexArchive()) {
        return;
      }
      const sid = String(openExternalCodexSessionId || '').trim();
      const findIn = (arr) => (Array.isArray(arr) ? arr.find((s) => s && s.sessionId === sid) : null);
      const sess =
        (typeof openExternalCodexSessionObj !== 'undefined' && openExternalCodexSessionObj) ||
        findIn(externalCodexSessions) ||
        (typeof externalCodexArchivedSessions !== 'undefined'
          ? findIn(externalCodexArchivedSessions)
          : null) || {
          sessionId: sid,
          title: sid,
          matchedVia: 'repo',
        };
      if (sess.archived) {
        if (typeof unarchiveExternalCodexSessionsRequest === 'function') {
          unarchiveExternalCodexSessionsRequest([sid], {
            isBatch: false,
            triggerBtn: elBtnExtArchiveCur,
          });
        }
      } else if (typeof openExternalCodexArchiveModal === 'function') {
        openExternalCodexArchiveModal({
          sessions: [sess],
          isBatch: false,
          triggerBtn: elBtnExtArchiveCur,
        });
      }
    });
  }

  elModalForceWt.addEventListener('change', () => {
    if (elModalForceWt.checked && !elModalRemoveWt.checked) {
      elModalRemoveWt.checked = true;
    }
    syncModalConfirmButton();
  });

  elModalRemoveWt.addEventListener('change', () => {
    if (!elModalRemoveWt.checked && elModalForceWt.checked) {
      elModalForceWt.checked = false;
    }
    syncModalConfirmButton();
  });

  if (elModalRebindSelect) {
    elModalRebindSelect.addEventListener('change', () => {
      if (!activeModalCtx || activeModalCtx.mode !== 'rebind_coordinator') return;
      const chosen = String(elModalRebindSelect.value || '').trim();
      if (chosen === '__manual__') {
        if (elModalRebindInput) {
          const curVal = String(elModalRebindInput.value || '').trim();
          const isFromCandidates = (activeModalCtx.candidates || []).some((c) => c.id === curVal);
          if (isFromCandidates) elModalRebindInput.value = '';
          elModalRebindInput.focus();
        }
      } else if (chosen && elModalRebindInput) {
        elModalRebindInput.value = chosen;
      } else if (!chosen && elModalRebindInput) {
        elModalRebindInput.value = '';
      }
      syncRebindModalPreview({ showEmptyError: false });
    });
  }

  if (typeof elBtnRebindCreate !== 'undefined' && elBtnRebindCreate) {
    elBtnRebindCreate.addEventListener('click', () => {
      triggerCreateAndRebindCoordinator();
    });
  }

  if (elModalRebindInput) {
    elModalRebindInput.addEventListener('input', () => {
      if (!activeModalCtx || activeModalCtx.mode !== 'rebind_coordinator') return;
      const raw = String(elModalRebindInput.value || '').trim();
      if (elModalRebindSelect && !elRebindSelectWrap?.hidden) {
        if (!raw) {
          elModalRebindSelect.value = '';
        } else {
          const hasOpt = [...elModalRebindSelect.options].some(
            (o) => o.value === raw && o.value !== '__manual__',
          );
          elModalRebindSelect.value = hasOpt ? raw : '__manual__';
        }
      }
      syncRebindModalPreview({ showEmptyError: false });
    });
    elModalRebindInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && activeModalCtx?.mode === 'rebind_coordinator' && !activeModalCtx.busy) {
        e.preventDefault();
        if (!elModalConfirm.disabled) elModalConfirm.click();
        else syncRebindModalPreview({ showEmptyError: true });
      }
    });
  }

  document.getElementById('composer-meta').addEventListener('click', (e) => {
    const slashBtn = e.target.closest('#btn-comp-slash');
    if (slashBtn && !slashBtn.disabled) {
      e.stopPropagation();
      triggerSlashButtonEntry();
      return;
    }
    const modelBtn = e.target.closest('#btn-comp-model');
    if (modelBtn && !modelBtn.disabled) {
      e.stopPropagation();
      toggleModelMenu();
      return;
    }
    const wtBtn = e.target.closest('#btn-comp-wt');
    if (wtBtn && openThreadObj?.worktreePath) {
      copyText(openThreadObj.worktreePath, L().copiedPath);
    }
  });

  const elComposerModelBanner = document.getElementById('composer-model-banner');
  if (elComposerModelBanner) {
    elComposerModelBanner.addEventListener('click', (e) => {
      const resetBtn = e.target.closest('#btn-comp-model-reset');
      if (!resetBtn || resetBtn.disabled) return;
      e.stopPropagation();
      resetThreadPendingModel({ focusInput: true });
    });
  }

  if (elSlashMenu) {
    elSlashMenu.addEventListener('click', (e) => {
      const opt = e.target.closest('.pt-slash-opt');
      if (!opt) return;
      e.stopPropagation();
      const idx = Number(opt.dataset.slashIdx);
      const item = Number.isInteger(idx) ? slashMenuFilteredItems[idx] : null;
      if (item) selectSlashCommandItem(item);
    });
  }

  if (elComposerSkillBar) {
    elComposerSkillBar.addEventListener('click', (e) => {
      const clearBtn = e.target.closest('#btn-clear-slash-skill');
      if (!clearBtn) return;
      e.stopPropagation();
      clearActiveSlashSkill({ stripPrefix: true });
      elChatInput?.focus();
    });
  }

  if (elComposerHostCmdBanner) {
    elComposerHostCmdBanner.addEventListener('click', (e) => {
      const actBtn = e.target.closest('[data-host-cmd-action]');
      if (!actBtn) return;
      e.stopPropagation();
      const action = actBtn.dataset.hostCmdAction || '';
      const ctx = pendingHostCmdPrompt;
      if (action === 'dismiss') {
        clearHostCommandBanner();
        elChatInput?.focus();
        return;
      }
      if (action === 'popout' && ctx) {
        const rawCmd = ctx.rawText || ctx.command;
        clearHostCommandBanner();
        if (elChatInput) {
          elChatInput.value = '';
          autoResizeInput();
        }
        executeHostCommandJump(rawCmd);
        return;
      }
      if (action === 'send-plain' && ctx) {
        clearHostCommandBanner();
        sendChatFollowUp({ bypassHostCmdCheck: true });
      }
    });
  }

  function stepBackModelMenuToLevel1() {
    const prevFamKey = modelMenuFamilyKey || modelMenuHoverFamilyKey;
    if (modelMenuHoverFamilyKey && !modelMenuFamilyKey) {
      closeModelSubmenu();
    } else {
      modelMenuFamilyKey = '';
      modelMenuHoverFamilyKey = '';
      renderModelMenu();
    }
    if (!elModelMenu) return;
    const match = prevFamKey
      ? [...elModelMenu.querySelectorAll('.pt-model-opt[data-family-key]')].find(
          (el) => el.dataset.familyKey === prevFamKey,
        )
      : null;
    (match || elModelMenu.querySelector('.pt-model-opt'))?.focus();
  }

  function enterModelFamilyLevel2(famKey, anchorRow = null, { focusSubmenu = false } = {}) {
    if (!famKey) return;
    if (!modelMenuFamilyKey && canUseModelMenuFlyout()) {
      const openedFlyout = openModelSubmenu(famKey, anchorRow, { focusFirst: focusSubmenu });
      if (openedFlyout) return;
    }
    closeModelSubmenu();
    modelMenuFamilyKey = famKey;
    renderModelMenu();
    const target =
      elModelMenu?.querySelector('.pt-model-opt.active') ||
      elModelMenu?.querySelector('.pt-model-opt');
    if (target) {
      target.focus();
      target.scrollIntoView({ block: 'nearest' });
    }
  }

  if (elModelMenu) {
    elModelMenu.addEventListener('pointerover', (e) => {
      if (!modelMenuOpen || modelMenuFamilyKey || !canUseModelMenuFlyout()) return;
      if (e.pointerType === 'touch') return;
      if (e.target.closest('.pt-model-submenu')) {
        clearModelSubmenuTimers();
        return;
      }
      const famOpt = e.target.closest('.pt-model-menu-card .pt-model-opt[data-family-key]');
      if (famOpt) {
        const famKey = famOpt.dataset.familyKey || '';
        if (!famKey) return;
        if (modelMenuCloseTimer) {
          clearTimeout(modelMenuCloseTimer);
          modelMenuCloseTimer = null;
        }
        if (modelMenuHoverFamilyKey === famKey) {
          if (modelMenuSwitchTimer) {
            clearTimeout(modelMenuSwitchTimer);
            modelMenuSwitchTimer = null;
          }
          return;
        }
        if (!modelMenuHoverFamilyKey) {
          openModelSubmenu(famKey, famOpt);
        } else {
          if (modelMenuSwitchTimer) clearTimeout(modelMenuSwitchTimer);
          modelMenuSwitchTimer = setTimeout(() => {
            modelMenuSwitchTimer = null;
            if (modelMenuOpen && !modelMenuFamilyKey) {
              openModelSubmenu(famKey, famOpt);
            }
          }, 95);
        }
        return;
      }
      const singleOpt = e.target.closest('.pt-model-menu-card .pt-model-opt[data-model-key]');
      if (singleOpt && modelMenuHoverFamilyKey) {
        scheduleCloseModelSubmenu(140);
      }
    });

    elModelMenu.addEventListener('mouseleave', () => {
      if (!modelMenuOpen || modelMenuFamilyKey || !modelMenuHoverFamilyKey) return;
      scheduleCloseModelSubmenu(180);
    });

    elModelMenu.addEventListener('click', (e) => {
      const backBtn = e.target.closest('.pt-model-back');
      if (backBtn) {
        e.stopPropagation();
        stepBackModelMenuToLevel1();
        return;
      }
      const opt = e.target.closest('.pt-model-opt');
      if (!opt) return;
      e.stopPropagation();
      const famKey = opt.dataset.familyKey || '';
      if (famKey) {
        enterModelFamilyLevel2(famKey, opt, { focusSubmenu: false });
        return;
      }
      const chosen = getModelByIdFromCatalog(opt.dataset.modelKey || '');
      if (chosen) selectThreadModel(chosen);
    });

    elModelMenu.addEventListener('keydown', (e) => {
      if (!modelMenuOpen) return;
      const inSubmenu = Boolean(document.activeElement?.closest?.('.pt-model-submenu'));
      if ((e.key === 'ArrowLeft' || e.key === 'Backspace') && (modelMenuFamilyKey || inSubmenu || modelMenuHoverFamilyKey)) {
        e.preventDefault();
        e.stopPropagation();
        stepBackModelMenuToLevel1();
        return;
      }
      const scope = inSubmenu
        ? elModelMenu.querySelector('.pt-model-submenu')
        : elModelMenu.querySelector('.pt-model-menu-card') || elModelMenu;
      const opts = [...scope.querySelectorAll('.pt-model-opt')];
      if (!opts.length) return;
      const idx = opts.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        opts[(idx + 1) % opts.length].focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        opts[(idx - 1 + opts.length) % opts.length].focus();
      } else if (e.key === 'ArrowRight' && idx >= 0 && opts[idx].dataset.familyKey) {
        e.preventDefault();
        enterModelFamilyLevel2(opts[idx].dataset.familyKey, opts[idx], { focusSubmenu: true });
      } else if (e.key === 'Enter' && idx >= 0) {
        e.preventDefault();
        if (opts[idx].dataset.familyKey) {
          enterModelFamilyLevel2(opts[idx].dataset.familyKey, opts[idx], { focusSubmenu: true });
        } else {
          opts[idx].click();
        }
      }
    });
  }

  window.addEventListener('resize', () => {
    if (modelMenuOpen && modelMenuHoverFamilyKey && !modelMenuFamilyKey) {
      repositionModelSubmenu();
    }
  });

  document.addEventListener('click', (e) => {
    if (slashMenuOpen) {
      if (
        !e.target.closest('#pt-slash-menu') &&
        !e.target.closest('#chat-input') &&
        !e.target.closest('#btn-comp-slash')
      ) {
        closeSlashMenu();
      }
    }
    if (!modelMenuOpen) return;
    if (e.target.closest('#pt-model-menu') || e.target.closest('#btn-comp-model')) return;
    closeModelMenu();
  });

  if (elToast) {
    elToast.addEventListener('click', (e) => {
      if (e.target.closest?.('[data-toast-action="close"]')) {
        e.stopPropagation();
        clearToast({ target: 'board' });
        return;
      }
      if (e.target.closest?.('[data-toast-action="toggle"]')) {
        e.stopPropagation();
        toggleToastDetail();
      }
    });
    elToast.addEventListener('mouseenter', () => pauseBoardToastTimer('board'));
    elToast.addEventListener('mouseleave', () => resumeBoardToastTimer('board'));
  }
  if (elToastDetail) {
    elToastDetail.addEventListener('mouseenter', () => pauseBoardToastTimer('board'));
    elToastDetail.addEventListener('mouseleave', () => resumeBoardToastTimer('board'));
  }
  if (elToastDetailClose) {
    elToastDetailClose.addEventListener('click', () => {
      clearToast({ target: 'board' });
    });
  }
  if (elToastDetailCopy) {
    elToastDetailCopy.addEventListener('click', async () => {
      if (!boardToastState.text) return;
      await copyText(boardToastState.text, '');
      elToastDetailCopy.textContent = L().toastCopiedBtn;
      if (toastCopyResetTimer) clearTimeout(toastCopyResetTimer);
      toastCopyResetTimer = setTimeout(() => {
        toastCopyResetTimer = null;
        if (elToastDetailCopy) elToastDetailCopy.textContent = L().toastCopyBtn;
      }, 1400);
    });
  }
  if (elThreadToast) {
    elThreadToast.addEventListener('click', (e) => {
      if (e.target.closest?.('[data-toast-action="close"]')) {
        e.stopPropagation();
        clearToast({ target: 'thread' });
        return;
      }
      if (e.target.closest?.('[data-toast-action="toggle"]')) {
        e.stopPropagation();
        toggleToastDetail(null, 'thread');
      }
    });
    elThreadToast.addEventListener('mouseenter', () => pauseBoardToastTimer('thread'));
    elThreadToast.addEventListener('mouseleave', () => resumeBoardToastTimer('thread'));
  }
  if (elThreadToastDetail) {
    elThreadToastDetail.addEventListener('mouseenter', () => pauseBoardToastTimer('thread'));
    elThreadToastDetail.addEventListener('mouseleave', () => resumeBoardToastTimer('thread'));
  }
  if (elThreadToastDetailClose) {
    elThreadToastDetailClose.addEventListener('click', () => {
      clearToast({ target: 'thread' });
    });
  }
  if (elThreadToastDetailCopy) {
    elThreadToastDetailCopy.addEventListener('click', async () => {
      if (!threadToastState.text) return;
      await copyText(threadToastState.text, '');
      elThreadToastDetailCopy.textContent = L().toastCopiedBtn;
      if (threadToastCopyResetTimer) clearTimeout(threadToastCopyResetTimer);
      threadToastCopyResetTimer = setTimeout(() => {
        threadToastCopyResetTimer = null;
        if (elThreadToastDetailCopy) elThreadToastDetailCopy.textContent = L().toastCopyBtn;
      }, 1400);
    });
  }

  elModalCancel.addEventListener('click', () => closePtModal());
  elModalClose.addEventListener('click', () => closePtModal());
  elModalBackdrop.addEventListener('click', (e) => {
    if (e.target === elModalBackdrop) closePtModal();
  });
  document.addEventListener('keydown', (e) => {
    if (isImeComposing || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      if (slashMenuOpen) {
        e.preventDefault();
        e.stopPropagation();
        closeSlashMenu({ keepFocus: true });
        return;
      }
      if (pendingHostCmdPrompt) {
        e.preventDefault();
        e.stopPropagation();
        clearHostCommandBanner();
        elChatInput?.focus();
        return;
      }
      if (modelMenuOpen) {
        e.preventDefault();
        e.stopPropagation();
        if (modelMenuFamilyKey || modelMenuHoverFamilyKey) {
          stepBackModelMenuToLevel1();
        } else {
          closeModelMenu();
          document.getElementById('btn-comp-model')?.focus();
        }
        return;
      }
      if (activeModalCtx && !activeModalCtx.busy) {
        closePtModal();
        return;
      }
      if (boardToastState.detailOpen) {
        toggleToastDetail(false, 'board');
        return;
      }
      if (typeof threadToastState !== 'undefined' && threadToastState.detailOpen) {
        toggleToastDetail(false, 'thread');
        return;
      }
      if (settingsScreenOpen) {
        closeSettingsScreen();
      }
    }
  });

  elModalConfirm.addEventListener('click', async () => {
    if (!activeModalCtx || activeModalCtx.busy) return;
    const ctx = activeModalCtx;
    const th = ctx.thread;
    const reqEpoch = typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0;
    if (ctx.mode === 'rebind_coordinator') {
      const check = validateRebindTargetId(elModalRebindInput?.value || '', ctx.oldCoordId);
      if (!check.ok) {
        syncRebindModalPreview({ showEmptyError: true });
        return;
      }
      ctx.targetId = check.targetId;
    }
    ctx.busy = true;
    elModalErr.hidden = true;
    elModalErr.textContent = '';
    elModalConfirm.disabled = true;
    elModalCancel.disabled = true;
    elModalClose.disabled = true;
    elModalRemoveWt.disabled = true;
    elModalDelBranch.disabled = true;
    elModalForceWt.disabled = true;
    if (elModalRebindInput) elModalRebindInput.disabled = true;
    if (elModalRebindSelect) elModalRebindSelect.disabled = true;
    if (typeof elBtnRebindCreate !== 'undefined' && elBtnRebindCreate) {
      elBtnRebindCreate.disabled = true;
    }
    syncModalConfirmButton();

    try {
      if (ctx.mode === 'rebind_coordinator') {
        const targetWsKey = String(
          (typeof activeScopeKey !== 'undefined' ? activeScopeKey : '') ||
            lastSnap?.scopeKey ||
            '',
        ).trim();
        const targetCoordId = String(ctx.oldCoordId || '').trim();
        const liveHostId = typeof getHostConvId === 'function' ? getHostConvId() : '';
        const hasBoardAnchor = Boolean(
          (typeof workspace !== 'undefined' ? String(workspace || '').trim() : '') ||
            targetWsKey ||
            targetCoordId,
        );
        const res = await postApi(
          '/api/rebind_coordinator',
          '/api/rebind_coordinator_get',
          buildScopePayload(
            {
              workspaceKey: targetWsKey,
              coordinatorId: targetCoordId,
              newCoordinatorId: ctx.targetId || '',
              migrateActiveThreads: true,
              ...(hasBoardAnchor && liveHostId && liveHostId !== targetCoordId
                ? { conversationId: '' }
                : {}),
            },
            { stripUnmatchedHostConv: true },
          ),
          { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true },
        );
        const curEpoch = typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0;
        if (reqEpoch !== curEpoch) {
          if (activeModalCtx === ctx) closePtModal(true);
          return;
        }
        if (!res?.ok || res.action !== 'rebind_coordinator') {
          ctx.busy = false;
          if (activeModalCtx === ctx) {
            const errMsg = res?.error || L().rebindErrToast;
            elModalErr.hidden = false;
            elModalErr.textContent = errMsg;
            elModalCancel.disabled = false;
            elModalClose.disabled = false;
            if (elModalRebindInput) elModalRebindInput.disabled = false;
            if (elModalRebindSelect) elModalRebindSelect.disabled = false;
            if (typeof elBtnRebindCreate !== 'undefined' && elBtnRebindCreate) {
              elBtnRebindCreate.disabled = false;
            }
            syncModalConfirmButton();
            syncRebindModalPreview({ showEmptyError: false, preserveError: true });
            flashToast(errMsg, 'err', 4200);
          }
          return;
        }
        if (activeModalCtx === ctx) {
          closePtModal(true);
        }
        manualPopoutConvId = '';
        lastBoardKey = '';
        loadedSettingsData = null;
        await refreshBoard(true);
        if (reqEpoch !== (typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0)) {
          return;
        }
        if (typeof loadSettingsData === 'function') {
          loadSettingsData({
            syncInputs: settingsScreenOpen && !settingsDirtyByUser && !isSettingsDraftDirty(),
          });
        }
        flashToast(L().rebindSuccessToast(Number(res.migratedCount) || 0), 'ok', 3200);
        return;
      }
      if (ctx.mode === 'plugin_update') {
        pluginUpdateApplying = true;
        clearUpdateCardNotice();
        renderUpdateCard();
        const res = await postApi(
          '/api/update_apply',
          '/api/update_apply_get',
          {
            channel: ctx.channel || '',
            persistChannel: true,
          },
          { timeoutMs: API_UPDATE_TIMEOUT_MS, allowGetFallback: false, expectServerInfo: true },
        );
        pluginUpdateApplying = false;
        if (!res?.ok) {
          ctx.busy = false;
          const errMsg = res?.error || L().updateToastApplyErr;
          elModalErr.hidden = false;
          elModalErr.textContent = errMsg;
          elModalConfirm.disabled = false;
          elModalCancel.disabled = false;
          elModalClose.disabled = false;
          syncModalConfirmButton();
          if (res?.errorCode === 'dirty_worktree' && pluginUpdateState) {
            pluginUpdateState = {
              ...pluginUpdateState,
              isDirty: true,
              dirtyCount: res.dirtyCount || pluginUpdateState.dirtyCount || 1,
              dirtyFiles: res.dirtyFiles || pluginUpdateState.dirtyFiles || [],
            };
          }
          setUpdateCardNotice(errMsg, 'err');
          renderUpdateCard();
          return;
        }
        closePtModal(true);
        if (res.status) {
          pluginUpdateState = res.status;
        }
        if (res.updated || res.needsReload) {
          pluginUpdateAppliedVersion = String(
            res.currentVersion ||
              res.status?.currentVersion ||
              pluginUpdateState?.currentVersion ||
              '',
          )
            .trim()
            .replace(/^v/i, '');
          setUpdateCardNotice(L().updateToastApplied, 'ok', 4800);
        } else {
          setUpdateCardNotice(L().updateToastUpToDate, 'ok', 2800);
        }
        syncSettingsUpdateDot();
        renderBoardDriftNotice();
        renderUpdateCard();
        return;
      }
      if (ctx.mode === 'delete_topic') {
        const tid = String(ctx.topic?.id || '').trim();
        await syncHostConversationScope();
        const res = await postApi(
          '/api/memory_save',
          '/api/memory_save_get',
          buildScopePayload({
            mode: 'delete',
            topic: tid,
          }, { stripUnmatchedHostConv: true }),
          { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true },
        );
        if (!res?.ok || res.action !== 'delete_topic') {
          throw new Error(res?.error || L().memSaveErrToast);
        }
        closePtModal(true);
        if (memoryActiveView === 'topic' && memoryActiveTopicId === tid) {
          memoryActiveView = 'index';
          memoryActiveTopicId = '';
          memoryActiveTopicData = null;
        }
        if (res.memory) {
          memorySnapshot = res.memory;
        }
        setMemoryDirty(false);
        lastMemoryTopicsKey = '';
        renderMemoryUi({ syncInputs: memoryActiveView === 'index' });
        flashToast(L().memTopicDeletedToast(tid), 'ok', 2800);
        return;
      }
      if (ctx.mode === 'archive_legacy_memory') {
        await syncHostConversationScope();
        const res = await postApi(
          '/api/memory_migrate',
          '/api/memory_migrate_get',
          buildScopePayload({
            action: 'archive_legacy',
          }, { stripUnmatchedHostConv: true }),
          { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true },
        );
        if (!res?.ok || res.action !== 'archive_legacy') {
          throw new Error(res?.error || L().memMigrateErrToast);
        }
        closePtModal(true);
        memoryActiveView = 'index';
        memoryActiveTopicId = '';
        memoryActiveTopicData = null;
        if (res.memory) memorySnapshot = res.memory;
        setMemoryDirty(false);
        lastMemoryTopicsKey = '';
        renderMemoryUi({ syncInputs: true });
        flashToast(
          L().memArchiveSuccessToast(res.legacyTopic?.id || ctx.legacyId || 'legacy'),
          'ok',
          3400,
        );
        return;
      }
      if (ctx.mode === 'split_memory_coord') {
        await syncHostConversationScope();
        const res = await postApi(
          '/api/memory_migrate',
          '/api/memory_migrate_get',
          buildScopePayload(
            {
              action: 'request_coordinator_split',
              coordinatorId: ctx.coordinatorId || '',
            },
            { stripUnmatchedHostConv: true },
          ),
          { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true },
        );
        if (!res?.ok || res.action !== 'request_coordinator_split') {
          throw new Error(res?.error || L().memMigrateErrToast);
        }
        closePtModal(true);
        flashToast(L().memSplitSentToast, 'ok', 3400);
        return;
      }
      if (ctx.mode === 'batch_archive_worktrees') {
        await submitBatchArchiveWorktrees(ctx);
        return;
      }
      if (ctx.mode === 'external_codex_archive') {
        await submitExternalCodexArchiveModal(ctx);
        return;
      }
      if (ctx.mode === 'split_legacy_topic') {
        const tid = String(ctx.topic?.id || '').trim();
        if (!tid) {
          closePtModal(true);
          return;
        }
        if (!hasLegacyTopicSplitCapability()) {
          throw new Error(L().memLegacySplitUnsupportedErr);
        }
        await syncHostConversationScope();
        const res = await postApi(
          '/api/memory_migrate',
          '/api/memory_migrate_get',
          buildScopePayload(
            {
              action: 'split_legacy_topic',
              topicId: tid,
              coordinatorId: ctx.coordinatorId || '',
            },
            { stripUnmatchedHostConv: true },
          ),
          { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true },
        );
        if (!res?.ok || res.action !== 'split_legacy_topic') {
          throw new Error(res?.error || L().memMigrateErrToast);
        }
        closePtModal(true);
        flashToast(L().memLegacySplitSentToast(res.topicId || tid), 'ok', 3400);
        return;
      }
      if (ctx.mode === 'codex_danger_sandbox') {
        closePtModal(true);
        if (typeof codexDraftSandbox !== 'undefined') codexDraftSandbox = 'danger-full-access';
        if (typeof codexDirtyByUser !== 'undefined') codexDirtyByUser = true;
        if (typeof syncCodexSandboxButtons === 'function') syncCodexSandboxButtons();
        if (typeof renderCodexSettingsCard === 'function') renderCodexSettingsCard(false);
        return;
      }
      if (ctx.mode === 'codex_install') {
        if (typeof codexInstallInFlight !== 'undefined') codexInstallInFlight = true;
        if (typeof renderCodexSettingsCard === 'function') renderCodexSettingsCard(false);
        const res = await postApi(
          '/api/codex_install',
          '',
          buildScopePayload({}, { stripUnmatchedHostConv: true }),
          { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true },
        );
        if (typeof codexInstallInFlight !== 'undefined') codexInstallInFlight = false;
        if (!res || res.action !== 'codex_install') {
          throw new Error(res?.error || L().codexInstallInvalidActionErr);
        }
        if (res.probe && typeof lastCodexProbe !== 'undefined') {
          lastCodexProbe = res.probe;
          if (typeof codexProbeLoadedAt !== 'undefined') {
            const probeHealthy =
              res.probe.ok !== false &&
              !res.probe.probeError &&
              !res.probe.loginStatus?.error;
            codexProbeLoadedAt = probeHealthy ? Date.now() : 0;
          }
        }
        if (!res.npmAvailable) {
          ctx.busy = false;
          elModalErr.hidden = false;
          elModalErr.textContent = res.error || L().codexInstallNoNpmErr;
          if (elModalCodexCopyRow) elModalCodexCopyRow.hidden = false;
          if (elModalCodexCmd) elModalCodexCmd.textContent = res.installCommand || 'npm install -g @openai/codex';
          elModalConfirm.disabled = false;
          elModalCancel.disabled = false;
          elModalClose.disabled = false;
          syncModalConfirmButton();
          if (typeof renderCodexSettingsCard === 'function') renderCodexSettingsCard(false);
          if (typeof syncDispatchModelSelectForState === 'function') {
            syncDispatchModelSelectForState({ onlyIfChanged: true });
          } else if (typeof populateDispatchModelSelect === 'function') {
            populateDispatchModelSelect();
          }
          return;
        }
        if (!res.ok || !res.installed) {
          throw new Error(res.error || res.outputSummary || 'Codex CLI installation failed.');
        }
        closePtModal(true);
        if (typeof renderCodexSettingsCard === 'function') renderCodexSettingsCard(true);
        if (typeof syncDispatchModelSelectForState === 'function') {
          syncDispatchModelSelectForState({ onlyIfChanged: true });
        } else if (typeof populateDispatchModelSelect === 'function') {
          populateDispatchModelSelect();
        }
        if (!res.probe && typeof loadCodexProbe === 'function') {
          loadCodexProbe(true);
        }
        if (res.staleConfiguredPath && typeof L().codexInstallStalePathWarn === 'function') {
          flashToast(L().codexInstallStalePathWarn(res.staleConfiguredPath), 'warn', 5200);
        } else {
          flashToast(
            res.needsLogin ? L().codexInstallNeedsLoginToast : L().codexInstallSuccessToast,
            res.needsLogin ? 'warn' : 'ok',
            4200,
          );
        }
        return;
      }
      if (ctx.mode === 'archive') {
        const removeWorktree = elModalRemoveWt.checked;
        const forceWorktree = removeWorktree && elModalForceWt.checked;
        const res = await postApi(
          '/api/archive',
          '/api/archive_get',
          buildScopePayload({
            threadId: th.threadId,
            removeWorktree,
            forceWorktree,
            deleteBranch: true,
          }, { stripUnmatchedHostConv: true }),
        );
        closePtModal(true);
        lastBoardKey = '';
        if (res?.ok && typeof ctx.onDone === 'function') await ctx.onDone(res);
        await refreshBoard(true);
        showArchiveResultToast(res);
      } else {
        const forceWorktree = elModalForceWt.checked;
        const deleteBranch = elModalDelBranch.checked;
        const res = await postApi(
          '/api/cleanup_worktree',
          '/api/cleanup_worktree_get',
          buildScopePayload({
            threadId: th.threadId,
            forceWorktree,
            deleteBranch,
          }, { stripUnmatchedHostConv: true }),
        );
        closePtModal(true);
        lastBoardKey = '';
        if (typeof ctx.onDone === 'function') await ctx.onDone(res);
        await refreshBoard(true);
        showCleanupResultToast(res);
      }
    } catch (err) {
      ctx.busy = false;
      const curEpoch = typeof scopeEpoch !== 'undefined' ? scopeEpoch : 0;
      const modalStillActive =
        activeModalCtx === ctx && (ctx.mode === 'plugin_update' || reqEpoch === curEpoch);
      if (ctx.mode === 'rebind_coordinator' && modalStillActive) {
        if (err?.isBackendMismatch && typeof markStaleBackendMismatch === 'function') {
          markStaleBackendMismatch(err.code || 'route_not_found');
        }
        flashToast(err?.message || L().rebindErrToast, 'err', 4200);
      }
      if (ctx.mode === 'plugin_update') {
        pluginUpdateApplying = false;
        if (err?.isBackendMismatch && typeof markStaleBackendMismatch === 'function') {
          markStaleBackendMismatch(err.code || 'route_not_found');
        }
        setUpdateCardNotice(err?.message || L().updateToastApplyErr, 'err');
        renderUpdateCard();
      }
      if (ctx.mode === 'batch_archive_worktrees' && modalStillActive) {
        if (err?.isBackendMismatch) {
          backendVersionMismatch = {
            kind: 'stale_backend',
            startedVersion: '',
            diskVersion: '',
            reason: err.code || 'route_not_found',
          };
        }
        flashToast(err?.message || L().batchArchiveErrToast, 'err', 4200);
      }
      if (ctx.mode === 'external_codex_archive' && modalStillActive) {
        if (err?.isBackendMismatch && typeof markStaleBackendMismatch === 'function') {
          markStaleBackendMismatch(err.code || 'route_not_found');
        }
        flashToast(err?.message || L().extCodexArchiveErrToast, 'err', 4200);
      }
      if (ctx.mode === 'codex_install') {
        if (typeof codexInstallInFlight !== 'undefined') codexInstallInFlight = false;
        if (typeof renderCodexSettingsCard === 'function') renderCodexSettingsCard(false);
      }
      if (!modalStillActive) return;
      elModalErr.hidden = false;
      elModalErr.textContent = err?.message || 'Request failed';
      elModalConfirm.disabled = false;
      elModalCancel.disabled = false;
      elModalClose.disabled = false;
      elModalRemoveWt.disabled = false;
      elModalDelBranch.disabled = false;
      elModalForceWt.disabled = false;
      if (elModalRebindInput) elModalRebindInput.disabled = false;
      if (elModalRebindSelect) elModalRebindSelect.disabled = false;
      if (typeof elBtnRebindCreate !== 'undefined' && elBtnRebindCreate) {
        elBtnRebindCreate.disabled = false;
      }
      syncModalConfirmButton();
      if (ctx.mode === 'rebind_coordinator') {
        syncRebindModalPreview({ showEmptyError: false, preserveError: true });
      }
    }
  });

  function handleChatInputKeydown(e) {
    if (typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId) {
      return;
    }
    if (isImeComposing || e.isComposing || e.keyCode === 229) {
      return;
    }
    if (slashMenuOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        moveSlashMenuSelection(1);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        moveSlashMenuSelection(-1);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        const activeItem = slashMenuFilteredItems[slashMenuActiveIndex] || null;
        if (activeItem) {
          selectSlashCommandItem(activeItem);
        }
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        const activeItem = slashMenuFilteredItems[slashMenuActiveIndex] || null;
        if (activeItem) {
          e.preventDefault();
          e.stopPropagation();
          selectSlashCommandItem(activeItem);
          return;
        }
        const isInitialLoading = Boolean(slashCatalogState.loading && !slashCatalogState.loadedAt);
        if (isInitialLoading) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeSlashMenu({ keepFocus: true });
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendChatFollowUp();
    }
  }

  // Composer auto-grow & IME-safe Enter submission + Slash autocomplete
  elChatInput.addEventListener('input', () => {
    autoResizeInput();
    if (!isImeComposing) {
      syncActiveSlashSkillWithInput();
      clearHostCommandBanner();
      syncSlashMenuFromInput();
    }
  });
  elChatInput.addEventListener('click', () => {
    if (!isImeComposing) syncSlashMenuFromInput();
  });
  elChatInput.addEventListener('keyup', (e) => {
    if (isImeComposing || e.isComposing || e.keyCode === 229) return;
    if (slashMenuOpen && (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Enter' || e.key === 'Tab' || e.key === 'Escape')) {
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
      syncSlashMenuFromInput();
    }
  });
  elChatInput.addEventListener('compositionstart', () => {
    isImeComposing = true;
  });
  elChatInput.addEventListener('compositionend', () => {
    isImeComposing = false;
    syncActiveSlashSkillWithInput();
    syncSlashMenuFromInput();
  });
  elSendBtn.addEventListener('click', handleComposerPrimaryAction);
  elChatInput.addEventListener('keydown', handleChatInputKeydown);

  // Dispatch drawer controls
  elNewBtn.addEventListener('click', () => {
    setDrawerOpen(!elDrawer.classList.contains('open'));
  });
  for (const [btn, mode] of [
    [elBtnModeWorktree, 'worktree'],
    [elBtnModeReadOnly, 'readonly'],
    [elBtnModeReview, 'review'],
  ]) {
    if (!btn) continue;
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      setDispatchThreadMode(mode);
    });
  }
  for (const [btn, eng] of [
    [elBtnEngineAgy, 'antigravity'],
    [elBtnEngineCodex, 'codex'],
  ]) {
    if (!btn) continue;
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      setDispatchEngine(eng);
    });
  }
  if (elBtnFCodexInstall) {
    elBtnFCodexInstall.addEventListener('click', () => {
      if (typeof openCodexInstallModal === 'function') {
        openCodexInstallModal(elBtnFCodexInstall);
      }
    });
  }
  if (elBtnFCodexCopyLogin) {
    elBtnFCodexCopyLogin.addEventListener('click', () => {
      copyText('codex login', L().codexCopiedCmdToast);
    });
  }
  if (elBtnFCodexSettings) {
    elBtnFCodexSettings.addEventListener('click', () => {
      setDrawerOpen(false);
      openSettingsScreen();
    });
  }
  if (elBtnModalCodexCopy) {
    elBtnModalCodexCopy.addEventListener('click', () => {
      const cmd = elModalCodexCmd?.textContent || 'npm install -g @openai/codex';
      copyText(cmd, '');
      elBtnModalCodexCopy.textContent = L().codexCopyDoneBtn;
      setTimeout(() => {
        if (elBtnModalCodexCopy) elBtnModalCodexCopy.textContent = L().codexCopyBtn;
      }, 1400);
    });
  }
  if (elFModel) {
    elFModel.addEventListener('change', () => {
      if (getDispatchEngine() === 'codex') {
        syncDispatchCodexEffortSelect(elFModel.value, '');
        return;
      }
      const grp = dispatchModelGroups.find((g) => g.key === elFModel.value) || null;
      populateSettingsTierSelect(elFTier, grp, grp?.defaultValue ?? '');
    });
  }
  document.getElementById('btn-close-drawer').addEventListener('click', () => {
    setDrawerOpen(false);
  });
  document.getElementById('btn-cancel-dispatch').addEventListener('click', () => {
    setDrawerOpen(false);
  });

  // Settings slide-over controls
  if (elBtnSettings) {
    elBtnSettings.addEventListener('click', openSettingsScreen);
  }
  if (elBtnSettingsBack) {
    elBtnSettingsBack.addEventListener('click', closeSettingsScreen);
  }
  if (elBtnScopeGlobal) {
    elBtnScopeGlobal.addEventListener('click', () => {
      if (settingsScope === 'global') return;
      settingsScope = 'global';
      settingsDirtyByUser = false;
      wdDirtyByUser = false;
      codexDirtyByUser = false;
      if (typeof resetSettingsRowDrafts === 'function') resetSettingsRowDrafts('global');
      renderSettingsScreen(true);
    });
  }
  if (elBtnScopeProject) {
    elBtnScopeProject.addEventListener('click', () => {
      const scopeKey =
        loadedSettingsData?.scopeKey || loadedSettingsData?.effective?.scopeKey || activeScopeKey || '';
      if (!scopeKey || settingsScope === 'project') return;
      settingsScope = 'project';
      settingsDirtyByUser = false;
      wdDirtyByUser = false;
      codexDirtyByUser = false;
      if (typeof resetSettingsRowDrafts === 'function') resetSettingsRowDrafts('project');
      renderSettingsScreen(true);
    });
  }
  for (const [elEng, elModel, elTier, rowKind] of [
    [elSetWorktreeEngine, elSetWorktree, elSetWorktreeTier, 'worktree'],
    [elSetReadOnlyEngine, elSetReadOnly, elSetReadOnlyTier, 'readOnly'],
    [elSetReviewEngine, elSetReview, elSetReviewTier, 'review'],
  ]) {
    if (elEng) {
      elEng.addEventListener('change', () => onSettingsRowEngineChange(rowKind));
    }
    if (elModel) {
      elModel.addEventListener('change', () => onSettingsRowModelChange(rowKind));
    }
    if (elTier) {
      elTier.addEventListener('change', () => onSettingsRowTierChange(rowKind));
    }
  }
  if (elBtnSettingsRefreshModels) {
    elBtnSettingsRefreshModels.addEventListener('click', async () => {
      if (settingsRefreshing) return;
      settingsRefreshing = true;
      elBtnSettingsRefreshModels.disabled = true;
      elBtnSettingsRefreshModels.classList.add('spinning');
      try {
        const shouldSync = !settingsDirtyByUser && !isSettingsDraftDirty();
        await Promise.allSettled([
          loadSelectableModels(true),
          loadSettingsData({ syncInputs: shouldSync, forceRefresh: true }),
          ...(typeof loadCodexProbe === 'function' ? [loadCodexProbe(true)] : []),
        ]);
      } finally {
        settingsRefreshing = false;
        elBtnSettingsRefreshModels.disabled = false;
        elBtnSettingsRefreshModels.classList.remove('spinning');
      }
    });
  }
  if (elBtnSettingsSave) {
    elBtnSettingsSave.addEventListener('click', () => {
      submitSettingsSave(false);
    });
  }
  if (elBtnSettingsReset) {
    elBtnSettingsReset.addEventListener('click', () => {
      submitSettingsSave(true);
    });
  }

  document.getElementById('btn-bind').addEventListener('click', async () => {
    await syncHostConversationScope();
    const res = await postApi('/api/init', '/api/init_get', buildScopePayload());
    if (res.ok) {
      manualPopoutConvId = '';
      flashToast(L().boundToast);
      lastBoardKey = '';
      refreshBoard(true);
    }
  });

  document.getElementById('btn-submit-dispatch').addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const title = document.getElementById('f-title').value.trim();
    const taskPrompt = document.getElementById('f-prompt').value.trim();
    const threadType = getDispatchThreadMode();
    const engine = getDispatchEngine();
    const createWorktree = threadType === 'worktree' && lastHasGitRepo !== false;
    const branch = createWorktree ? document.getElementById('f-branch').value.trim() : '';
    const model = readDispatchModelValue();
    const reasoningEffort = readDispatchReasoningEffortValue();
    const errEl = document.getElementById('dispatch-msg');
    errEl.textContent = '';

    if (!title || !taskPrompt) {
      errEl.textContent = L().fErrReq;
      return;
    }
    btn.disabled = true;
    btn.textContent = L().fCreating;
    try {
      await syncHostConversationScope();
      const boardCoordId =
        lastSnap && lastSnapScopeEpoch === scopeEpoch && lastSnap.scopeKey
          ? String(lastSnap.coordinator?.conversationId || '').trim()
          : '';
      const res = await postApi(
        '/api/dispatch',
        '/api/dispatch_get',
        buildScopePayload({
          title,
          taskPrompt,
          branch,
          model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          engine,
          threadType,
          createWorktree,
          ...(boardCoordId ? { coordinatorId: boardCoordId } : {}),
        }, { stripUnmatchedHostConv: true }),
      );
      if (!res.ok) {
        errEl.textContent = res.error || 'Error';
      } else {
        document.getElementById('f-title').value = '';
        document.getElementById('f-branch').value = '';
        document.getElementById('f-prompt').value = '';
        dispatchThreadMode = lastHasGitRepo !== false ? 'worktree' : 'readonly';
        dispatchEngineOverride = '';
        resetDispatchModelSelect();
        setDrawerOpen(false);
        if (typeof dispatchModelSelectDirty !== 'undefined') {
          dispatchModelSelectDirty = true;
        }
        lastBoardKey = '';
        await refreshBoard(true);
        openThreadPrimary(res.thread.threadId);
      }
    } catch (e) {
      errEl.textContent = e.message;
    } finally {
      btn.disabled = false;
      btn.textContent = L().fSubmit;
    }
  });

  for (const memField of [
    elMemEditor,
    elMemTopicId,
    elMemTopicTitle,
    elMemTopicKeywords,
    elMemTopicSummary,
  ]) {
    if (!memField) continue;
    memField.addEventListener('compositionstart', () => {
      memoryImeComposing = true;
    });
    memField.addEventListener('compositionend', () => {
      memoryImeComposing = false;
      setMemoryDirty(true);
    });
    memField.addEventListener('input', () => {
      clearMemoryError();
      setMemoryDirty(true);
    });
  }

  if (elBtnMemNewTopic) {
    elBtnMemNewTopic.addEventListener('click', openNewMemoryTopic);
  }
  if (elBtnMemBackIndex) {
    elBtnMemBackIndex.addEventListener('click', () => switchToThinIndexView({ forceSync: true }));
  }
  if (elBtnMemDelTopic) {
    elBtnMemDelTopic.addEventListener('click', (ev) => {
      if (!memoryActiveTopicId) return;
      const topicObj =
        memoryActiveTopicData ||
        (memorySnapshot?.topics || []).find((x) => x.id === memoryActiveTopicId) || {
          id: memoryActiveTopicId,
          title: memoryActiveTopicId,
        };
      openMemoryActionModal({ mode: 'delete_topic', topic: topicObj, triggerBtn: ev.currentTarget });
    });
  }
  if (elBtnMemSplitCoord) {
    elBtnMemSplitCoord.addEventListener('click', (ev) => {
      openMemoryActionModal({ mode: 'split_memory_coord', triggerBtn: ev.currentTarget });
    });
  }
  if (elBtnMemArchiveLegacy) {
    elBtnMemArchiveLegacy.addEventListener('click', (ev) => {
      openMemoryActionModal({ mode: 'archive_legacy_memory', triggerBtn: ev.currentTarget });
    });
  }

  document.getElementById('btn-save-mem').addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const t = L();
    const content = elMemEditor ? elMemEditor.value : '';
    const isTopicSave = memoryActiveView === 'topic' || memoryActiveView === 'new_topic';
    clearMemoryError();

    let topicId = '';
    let topicTitle = '';
    let topicKeywords = '';
    let topicSummary = '';
    if (isTopicSave) {
      if (!supportsTopicMemory()) {
        showMemoryError(t.memUnsupportedErr);
        flashToast(t.memUnsupportedErr, 'warn', 4200);
        return;
      }
      topicId = String(
        memoryActiveView === 'topic' ? memoryActiveTopicId : elMemTopicId?.value || '',
      ).trim();
      if (!topicId || !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/i.test(topicId) || topicId.includes('--')) {
        showMemoryError(t.memTopicEmptyErr);
        if (elMemTopicId && !elMemTopicId.readOnly) elMemTopicId.focus();
        return;
      }
      const isNewTopicCreate = memoryActiveView === 'new_topic';
      if (isNewTopicCreate) {
        const normalizedNewId = topicId.toLowerCase();
        const existingTopics = Array.isArray(memorySnapshot?.topics) ? memorySnapshot.topics : [];
        if (existingTopics.some((x) => String(x?.id || '').toLowerCase() === normalizedNewId)) {
          showMemoryError(t.memTopicExistsErr(normalizedNewId));
          if (elMemTopicId && !elMemTopicId.readOnly) elMemTopicId.focus();
          return;
        }
      }
      topicTitle = String(elMemTopicTitle?.value || '').trim();
      topicKeywords = String(elMemTopicKeywords?.value || '').trim();
      topicSummary = String(elMemTopicSummary?.value || '').trim();
    }

    btn.disabled = true;
    btn.textContent = t.libSaving;
    try {
      await syncHostConversationScope();
      const payload = isTopicSave
        ? buildScopePayload({
            mode: 'replace',
            topic: topicId,
            title: topicTitle,
            keywords: topicKeywords,
            summary: topicSummary,
            content,
            createOnly: memoryActiveView === 'new_topic',
          }, { stripUnmatchedHostConv: true })
        : buildScopePayload({
            mode: 'replace',
            content,
          }, { stripUnmatchedHostConv: true });
      const res = await postApi(
        '/api/memory_save',
        '/api/memory_save_get',
        payload,
        { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true },
      );
      const expectedAction = isTopicSave ? 'save_topic' : 'save_index';
      const actionValid = isTopicSave
        ? res?.action === expectedAction
        : !res?.action || res.action === expectedAction;
      if (!res?.ok || !actionValid) {
        const msg = res?.error || L().memSaveErrToast;
        showMemoryError(msg);
        flashToast(msg, 'err', 4200);
        return;
      }
      if (isTopicSave) {
        const savedId = res.topic?.id || topicId.toLowerCase();
        memoryActiveView = 'topic';
        memoryActiveTopicId = savedId;
        memoryActiveTopicData = res.topic || null;
        if (res.memory) memorySnapshot = res.memory;
        setMemoryDirty(false);
        lastMemoryTopicsKey = '';
        renderMemoryUi({ syncInputs: true });
        flashToast(L().memTopicSavedToast(savedId), 'ok', 2800);
      } else {
        memorySnapshot = res;
        setMemoryDirty(false);
        lastMemoryTopicsKey = '';
        renderMemoryUi({ syncInputs: true });
        flashToast(L().libSaved, 'ok', 2600);
      }
    } catch (err) {
      const msg = err?.message || L().memSaveErrToast;
      showMemoryError(msg);
      flashToast(msg, 'err', 4200);
    } finally {
      btn.disabled = false;
      btn.textContent = memoryActiveView === 'index' ? L().libSave : L().memSaveTopicBtn;
    }
  });
  document.getElementById('btn-reload-mem').addEventListener('click', () => {
    clearMemoryError();
    if (memoryActiveView === 'topic' && memoryActiveTopicId) {
      openMemoryTopic(memoryActiveTopicId);
    } else {
      loadMemory({ forceSyncEditor: true });
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (typeof syncLiveDurationTimer === 'function') syncLiveDurationTimer();
    if (!document.hidden) {
      if (typeof refreshRelativeTimeElements === 'function') {
        refreshRelativeTimeElements();
      }
      if (openThreadId) refreshOpenThread(false, false);
      if (settingsScreenOpen) {
        loadSettingsData({
          syncInputs: !settingsDirtyByUser && !isSettingsDraftDirty(),
        });
      }
      refreshBoard(false);
    }
  });

  // ---------- Background Watchdog Patrol UI & Settings ----------
  const WD_DEFAULT_VALS = {
    enabled: true,
    patrolIntervalSec: 30,
    stallThresholdMin: 10,
    bgTaskThresholdMin: 20,
    mismatchGraceMin: 2,
    cooldownMin: 10,
    escalatedCooldownMin: 30,
    defaultSnoozeMin: 30,
  };

  function isWatchdogInputFocused() {
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (!active) return false;
    return [
      elSetWdInterval,
      elSetWdStall,
      elSetWdBgTask,
      elSetWdMismatch,
      elSetWdCooldown,
      elSetWdEscalated,
    ].includes(active);
  }

  function flashWatchdogToast(msg, tone = 'ok', durationMs = 2800) {
    if (wdToastTimer) {
      clearTimeout(wdToastTimer);
      wdToastTimer = null;
    }
    if (!elWdSettingsToast) return;
    const text = String(msg || '');
    elWdSettingsToast.className =
      tone === 'err' ? 'toast err' : tone === 'warn' ? 'toast warn' : 'toast';
    elWdSettingsToast.textContent = text;
    elWdSettingsToast.title = text;
    if (text && durationMs > 0) {
      wdToastTimer = setTimeout(() => {
        wdToastTimer = null;
        if (!elWdSettingsToast) return;
        elWdSettingsToast.textContent = '';
        elWdSettingsToast.title = '';
        elWdSettingsToast.className = 'toast';
      }, durationMs);
    }
  }

  function refreshWatchdogPatrolTooltip(snap = lastSnap) {
    if (!elBtnWatchdogPatrol) return '';
    const t = L();
    const wd = snap?.watchdog || null;
    const enabled = wd ? wd.enabled !== false : true;
    const thrMin = Number(wd?.stallThresholdMin) || WD_DEFAULT_VALS.stallThresholdMin;
    const intervalSec = Number(wd?.patrolIntervalSec) || WD_DEFAULT_VALS.patrolIntervalSec;
    const lastPatrolText = wd?.lastPatrolAt
      ? formatWatchdogPatrolTime(wd.lastPatrolAt, t)
      : t.wdNeverPatrolled;
    const tip = t.wdPatrolTip(enabled, lastPatrolText, thrMin, intervalSec);
    elBtnWatchdogPatrol.title = tip;
    return tip;
  }

  function renderBoardWatchdogChip(snap) {
    if (!elBtnWatchdogPatrol || !elLblWdPatrol) return;
    const t = L();
    const hasCoord = Boolean(snap?.coordinator?.conversationId);
    const supported = supportsWatchdogPatrol();
    if (!hasCoord || !supported) {
      elBtnWatchdogPatrol.hidden = true;
      return;
    }
    const wd = snap?.watchdog || null;
    const enabled = wd ? wd.enabled !== false : true;
    const stalledCount = Number(wd?.stalledCount) || 0;

    elBtnWatchdogPatrol.hidden = false;
    elBtnWatchdogPatrol.disabled = wdPatrolling;
    elBtnWatchdogPatrol.classList.toggle('is-stalled', stalledCount > 0);
    elBtnWatchdogPatrol.classList.toggle('is-off', !enabled && stalledCount === 0);
    elBtnWatchdogPatrol.classList.toggle('is-busy', wdPatrolling);
    elLblWdPatrol.textContent = wdPatrolling
      ? t.wdPatrolBusy
      : stalledCount > 0
        ? t.wdPatrolStalledBtn(stalledCount)
        : enabled
          ? t.wdPatrolBtn
          : t.wdPatrolOffBtn;
    refreshWatchdogPatrolTooltip(snap);
  }

  function getWatchdogEffectiveForSettings() {
    const effWd = loadedSettingsData?.effective?.watchdog;
    if (effWd && typeof effWd === 'object') return effWd;
    const globalSaved = loadedSettingsData?.settings?.watchdog || WD_DEFAULT_VALS;
    return {
      ...WD_DEFAULT_VALS,
      ...globalSaved,
      source: 'global',
      hasProjectOverride: false,
      global: { ...WD_DEFAULT_VALS, ...globalSaved },
      project: {},
    };
  }

  function syncWatchdogEnabledButtons() {
    const isProject = settingsScope === 'project';
    const map = [
      [elBtnWdEnabledInherit, 'inherit'],
      [elBtnWdEnabledOn, 'true'],
      [elBtnWdEnabledOff, 'false'],
    ];
    for (const [btn, val] of map) {
      if (!btn) continue;
      if (val === 'inherit') {
        btn.hidden = !isProject;
      }
      const active = wdDraftEnabled === val;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }

  /**
   * Build structured HTML and plain-text fallback for #wd-settings-meta.
   */
  function renderWatchdogSettingsMeta(source, lastPatrol, stalledCount, intervalSec = 30) {
    const t = L();
    const parts =
      typeof t.wdMetaParts === 'function'
        ? t.wdMetaParts(source, lastPatrol, stalledCount, intervalSec)
        : [{ kind: 'text', text: t.wdMetaLine(source, lastPatrol, stalledCount, intervalSec) }];
    const text = t.wdMetaLine(source, lastPatrol, stalledCount, intervalSec);
    const html = parts
      .filter((p) => p && p.text)
      .map((p) => {
        if (p.kind === 'stalled') {
          return (
            `<span class="wd-meta-item is-stalled" data-meta="stalled">` +
            `<span class="wd-meta-dot" aria-hidden="true"></span>` +
            `<span>${esc(p.text)}</span>` +
            `</span>`
          );
        }
        return `<span class="wd-meta-item" data-meta="${esc(p.kind || 'meta')}">${esc(p.text)}</span>`;
      })
      .join('');
    return { html, text };
  }

  function renderWatchdogSettingsCard(syncInputs = false) {
    if (!elWdCard) return;
    const t = L();
    const supported = supportsWatchdogPatrol();
    const effWd = getWatchdogEffectiveForSettings();
    const globalCfg = effWd.global || WD_DEFAULT_VALS;
    const projCfg = effWd.project || {};
    const isProject = settingsScope === 'project';
    const scopeKey = loadedSettingsData?.scopeKey || loadedSettingsData?.effective?.scopeKey || activeScopeKey || '';

    const lblHdr = document.getElementById('lbl-wd-hdr');
    if (lblHdr) lblHdr.textContent = t.wdHdr;
    const lblEn = document.getElementById('lbl-wd-enabled');
    if (lblEn) lblEn.textContent = t.wdEnabledLabel;
    if (elBtnWdEnabledInherit) {
      elBtnWdEnabledInherit.textContent = t.wdEnabledFollow(
        globalCfg.enabled !== false ? t.wdEnabledOn : t.wdEnabledOff,
      );
    }
    if (elBtnWdEnabledOn) elBtnWdEnabledOn.textContent = t.wdEnabledOn;
    if (elBtnWdEnabledOff) elBtnWdEnabledOff.textContent = t.wdEnabledOff;

    const descEl = document.getElementById('desc-wd-enabled');
    if (descEl) {
      const projLabel =
        loadedSettingsData?.effective?.projectName ||
        lastSnap?.projectName ||
        loadedSettingsData?.effective?.scopeLabel ||
        lastSnap?.scopeTitle ||
        scopeKey;
      descEl.textContent = isProject ? t.wdDescProject(projLabel) : t.wdDescGlobal;
    }

    const labelPairs = [
      ['lbl-wd-interval', t.wdIntervalLabel],
      ['lbl-wd-stall', t.wdStallLabel],
      ['lbl-wd-bgtask', t.wdBgTaskLabel],
      ['lbl-wd-mismatch', t.wdMismatchLabel],
      ['lbl-wd-cooldown', t.wdCooldownLabel],
      ['lbl-wd-escalated', t.wdEscalatedLabel],
    ];
    for (const [id, text] of labelPairs) {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    }

    if (elWdStatusBadge) {
      elWdStatusBadge.hidden = false;
      if (!supported) {
        elWdStatusBadge.className = 'update-badge warn';
        elWdStatusBadge.textContent = t.wdBadgeReload;
      } else if (effWd.enabled !== false) {
        elWdStatusBadge.className = 'update-badge ok';
        elWdStatusBadge.textContent = t.wdBadgeOn;
      } else {
        elWdStatusBadge.className = 'update-badge';
        elWdStatusBadge.textContent = t.wdBadgeOff;
      }
    }

    const numBindings = [
      [elSetWdInterval, 'patrolIntervalSec'],
      [elSetWdStall, 'stallThresholdMin'],
      [elSetWdBgTask, 'bgTaskThresholdMin'],
      [elSetWdMismatch, 'mismatchGraceMin'],
      [elSetWdCooldown, 'cooldownMin'],
      [elSetWdEscalated, 'escalatedCooldownMin'],
    ];

    if (syncInputs || (!wdDirtyByUser && !isWatchdogInputFocused())) {
      if (isProject) {
        wdDraftEnabled =
          typeof projCfg.enabled === 'boolean' ? (projCfg.enabled ? 'true' : 'false') : 'inherit';
      } else {
        wdDraftEnabled = globalCfg.enabled !== false ? 'true' : 'false';
      }
      for (const [inp, key] of numBindings) {
        if (!inp) continue;
        const gVal = globalCfg[key] ?? WD_DEFAULT_VALS[key];
        if (isProject) {
          inp.placeholder = String(gVal);
          inp.value = typeof projCfg[key] === 'number' ? String(projCfg[key]) : '';
        } else {
          inp.placeholder = String(WD_DEFAULT_VALS[key]);
          inp.value = String(gVal);
        }
      }
    } else {
      for (const [inp, key] of numBindings) {
        if (!inp) continue;
        const gVal = globalCfg[key] ?? WD_DEFAULT_VALS[key];
        inp.placeholder = isProject ? String(gVal) : String(WD_DEFAULT_VALS[key]);
      }
    }
    syncWatchdogEnabledButtons();

    const controlsDisabled = !supported || wdSaving;
    for (const btn of [elBtnWdEnabledInherit, elBtnWdEnabledOn, elBtnWdEnabledOff]) {
      if (btn) btn.disabled = controlsDisabled;
    }
    for (const [inp] of numBindings) {
      if (inp) inp.disabled = controlsDisabled;
    }

    if (elWdUnsupportedHint) {
      elWdUnsupportedHint.hidden = supported;
      elWdUnsupportedHint.textContent = supported ? '' : t.wdUnsupportedErr;
    }

    if (elWdSettingsMeta) {
      const snapWd = lastSnap?.watchdog || null;
      const srcLabel = effWd.hasProjectOverride ? t.wdSourceProject : t.wdSourceGlobal;
      const intervalSec =
        Number(effWd?.patrolIntervalSec) ||
        Number(snapWd?.patrolIntervalSec) ||
        WD_DEFAULT_VALS.patrolIntervalSec;
      const lastPatrolText = snapWd?.lastPatrolAt
        ? formatWatchdogPatrolTime(snapWd.lastPatrolAt, t)
        : t.wdNeverPatrolled;
      const stalledCount = Number(snapWd?.stalledCount) || 0;
      const wdMeta = renderWatchdogSettingsMeta(
        srcLabel,
        lastPatrolText,
        stalledCount,
        intervalSec,
      );
      elWdSettingsMeta.innerHTML = wdMeta.html;
      if (typeof elWdSettingsMeta.setAttribute === 'function') {
        elWdSettingsMeta.setAttribute('aria-label', wdMeta.text);
      }
    }

    if (elBtnWdSave) {
      elBtnWdSave.disabled = controlsDisabled;
      elBtnWdSave.textContent = wdSaving ? t.wdSavingBtn : t.wdSaveBtn;
    }
    if (elBtnWdReset) {
      elBtnWdReset.textContent = isProject ? t.wdResetProjectBtn : t.wdResetGlobalBtn;
      elBtnWdReset.disabled = controlsDisabled || (isProject && !effWd.hasProjectOverride && !wdDirtyByUser);
    }
    if (elBtnWdPatrolNow) {
      const canPatrol = Boolean(supported && lastSnap?.coordinator?.conversationId);
      elBtnWdPatrolNow.hidden = !canPatrol;
      elBtnWdPatrolNow.disabled = !canPatrol || wdPatrolling;
      elBtnWdPatrolNow.textContent = wdPatrolling ? t.wdPatrolBusy : t.wdPatrolNowBtn;
    }
  }

  function readWatchdogSettingsDraft() {
    const isProject = settingsScope === 'project';
    const patch = {};
    if (isProject) {
      patch.enabled = wdDraftEnabled === 'inherit' ? '' : wdDraftEnabled === 'true';
    } else {
      patch.enabled = wdDraftEnabled !== 'false';
    }
    const fields = [
      [elSetWdInterval, 'patrolIntervalSec'],
      [elSetWdStall, 'stallThresholdMin'],
      [elSetWdBgTask, 'bgTaskThresholdMin'],
      [elSetWdMismatch, 'mismatchGraceMin'],
      [elSetWdCooldown, 'cooldownMin'],
      [elSetWdEscalated, 'escalatedCooldownMin'],
    ];
    for (const [inp, key] of fields) {
      if (!inp) continue;
      const raw = String(inp.value ?? '').trim();
      if (!raw) {
        if (isProject) patch[key] = '';
      } else {
        const n = Number(raw);
        if (Number.isFinite(n)) patch[key] = Math.round(n);
      }
    }
    return patch;
  }

  async function submitWatchdogSettingsSave(reset = false) {
    if (wdSaving) return;
    const t = L();
    if (!supportsWatchdogPatrol()) {
      flashWatchdogToast(t.wdUnsupportedErr, 'err', 3600);
      return;
    }
    const scopeKey =
      loadedSettingsData?.scopeKey || loadedSettingsData?.effective?.scopeKey || activeScopeKey || '';
    const activeScope = settingsScope === 'project' && scopeKey ? 'project' : 'global';
    wdSaving = true;
    if (elWdSettingsErr) {
      elWdSettingsErr.hidden = true;
      elWdSettingsErr.textContent = '';
    }
    renderWatchdogSettingsCard(false);

    try {
      await syncHostConversationScope();
      const prevScopeKey = loadedSettingsData?.scopeKey || '';
      const payload = buildScopePayload({
        scope: activeScope,
        section: 'watchdog',
        ...(scopeKey ? { workspaceKey: scopeKey } : {}),
        reset,
      });
      if (!reset) {
        payload.watchdog = readWatchdogSettingsDraft();
      }
      const res = await postApi(
        '/api/settings_save',
        '/api/settings_save_get',
        payload,
        { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true },
      );
      if (!res?.ok || !res?.settings?.watchdog) {
        const msg = res?.error || t.wdSaveErr;
        if (elWdSettingsErr) {
          elWdSettingsErr.hidden = false;
          elWdSettingsErr.textContent = msg;
        }
        flashWatchdogToast(msg, 'err', 3600);
        return;
      }
      const nextScopeKey =
        activeScope === 'global' && prevScopeKey
          ? prevScopeKey
          : res.scopeKey || res.effective?.scopeKey || scopeKey;
      loadedSettingsData = {
        settings: res.settings,
        effective: res.effective,
        scopeKey: nextScopeKey,
        coordinatorModelDisplayName:
          res.coordinatorModelDisplayName ||
          res.effective?.coordinatorModelDisplayName ||
          loadedSettingsData?.coordinatorModelDisplayName ||
          '',
        coordinatorModel:
          res.coordinatorModel ||
          res.effective?.coordinatorModel ||
          loadedSettingsData?.coordinatorModel ||
          '',
      };
      wdDirtyByUser = false;
      renderWatchdogSettingsCard(true);
      flashWatchdogToast(
        reset
          ? activeScope === 'project'
            ? t.wdClearedProjToast
            : t.wdResetToast
          : t.wdSavedToast,
      );
      lastBoardKey = '';
      refreshBoard(true);
    } catch (err) {
      const msg = err?.message || t.wdSaveErr;
      if (elWdSettingsErr) {
        elWdSettingsErr.hidden = false;
        elWdSettingsErr.textContent = msg;
      }
      flashWatchdogToast(msg, 'err', 3600);
    } finally {
      wdSaving = false;
      renderWatchdogSettingsCard(false);
    }
  }

  async function runWatchdogManualPatrol({ threadId = '', wakeCheck = false, triggerBtn = null } = {}) {
    const t = L();
    if (!supportsWatchdogPatrol()) {
      flashToast(t.wdUnsupportedErr, 'err', 3600);
      return;
    }
    if (threadId && wdBusyThreadIds.has(threadId)) return;
    if (!threadId && wdPatrolling) return;

    if (threadId) wdBusyThreadIds.add(threadId);
    else wdPatrolling = true;
    if (triggerBtn) triggerBtn.disabled = true;
    if (lastSnap) renderBoardWatchdogChip(lastSnap);
    if (settingsScreenOpen) renderWatchdogSettingsCard(false);

    try {
      await syncHostConversationScope();
      const expectedAction = wakeCheck && threadId ? 'wake_check' : 'patrol';
      const payload = buildScopePayload(
        {
          workspaceKey: activeScopeKey || lastSnap?.scopeKey || '',
          coordinatorId: lastSnap?.coordinator?.conversationId || '',
          ...(threadId ? { threadId } : {}),
          ...(wakeCheck ? { wakeCheck: true } : {}),
        },
        { stripUnmatchedHostConv: true },
      );
      const res = await postApi(
        '/api/watchdog_patrol',
        '/api/watchdog_patrol_get',
        payload,
        { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true },
      );
      if (!res?.ok || res.action !== expectedAction) {
        flashToast(res?.error || t.wdPatrolErrToast, 'err', 3600);
        return;
      }
      if (expectedAction === 'wake_check') {
        if (res.alertedCount > 0) {
          flashToast(t.wdWakeSentToast, 'ok', 2800);
        } else if (res.deferredCount > 0) {
          flashToast(t.wdWakeDeferredToast, 'warn', 3400);
        } else {
          flashToast(t.wdWakeHealthyToast, 'ok', 2600);
        }
      } else if (res.skipped && res.reason === 'no_active_threads') {
        const msg = t.wdPatrolSkippedToast;
        if (settingsScreenOpen) flashWatchdogToast(msg, 'ok', 2600);
        else flashToast(msg, 'ok', 2400);
      } else {
        const msg = t.wdPatrolOkToast(Number(res.checkedCount) || 0, Number(res.stalledCount) || 0);
        const tone = (Number(res.stalledCount) || 0) > 0 ? 'warn' : 'ok';
        if (settingsScreenOpen) flashWatchdogToast(msg, tone, 3200);
        else flashToast(msg, tone, 3000);
      }
      lastBoardKey = '';
      await refreshBoard(true);
    } catch (err) {
      const msg = err?.message || t.wdPatrolErrToast;
      if (settingsScreenOpen) flashWatchdogToast(msg, 'err', 3600);
      else flashToast(msg, 'err', 3600);
    } finally {
      if (threadId) wdBusyThreadIds.delete(threadId);
      else wdPatrolling = false;
      if (triggerBtn) triggerBtn.disabled = false;
      if (lastSnap) renderBoardWatchdogChip(lastSnap);
      if (settingsScreenOpen) renderWatchdogSettingsCard(false);
    }
  }

  async function runWatchdogThreadSnooze(threadId, { clear = false, triggerBtn = null } = {}) {
    if (!threadId || wdBusyThreadIds.has(threadId)) return;
    const t = L();
    if (!supportsWatchdogPatrol()) {
      flashToast(t.wdUnsupportedErr, 'err', 3600);
      return;
    }
    wdBusyThreadIds.add(threadId);
    if (triggerBtn) triggerBtn.disabled = true;
    try {
      await syncHostConversationScope();
      const expectedAction = clear ? 'unsnooze' : 'snooze';
      const payload = buildScopePayload(
        {
          threadId,
          clear: Boolean(clear),
          workspaceKey: activeScopeKey || lastSnap?.scopeKey || '',
          coordinatorId: lastSnap?.coordinator?.conversationId || '',
        },
        { stripUnmatchedHostConv: true },
      );
      const res = await postApi(
        '/api/watchdog_snooze',
        '/api/watchdog_snooze_get',
        payload,
        { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true },
      );
      if (!res?.ok || res.action !== expectedAction) {
        flashToast(res?.error || t.wdSnoozeErrToast, 'err', 3600);
        return;
      }
      flashToast(
        clear ? t.wdUnsnoozedToast : t.wdSnoozedToast(Number(res.minutes) || 30),
        'ok',
        2600,
      );
      lastBoardKey = '';
      await refreshBoard(true);
    } catch (err) {
      flashToast(err?.message || t.wdSnoozeErrToast, 'err', 3600);
    } finally {
      wdBusyThreadIds.delete(threadId);
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  if (elBtnWatchdogPatrol) {
    elBtnWatchdogPatrol.addEventListener('click', (e) => {
      e.stopPropagation();
      runWatchdogManualPatrol({ triggerBtn: elBtnWatchdogPatrol });
    });
    const syncPatrolTip = () => {
      refreshWatchdogPatrolTooltip(lastSnap);
    };
    elBtnWatchdogPatrol.addEventListener('mouseenter', syncPatrolTip);
    elBtnWatchdogPatrol.addEventListener('focus', syncPatrolTip);
  }
  for (const [btn, val] of [
    [elBtnWdEnabledInherit, 'inherit'],
    [elBtnWdEnabledOn, 'true'],
    [elBtnWdEnabledOff, 'false'],
  ]) {
    if (!btn) continue;
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      wdDraftEnabled = val;
      wdDirtyByUser = true;
      syncWatchdogEnabledButtons();
      renderWatchdogSettingsCard(false);
    });
  }
  for (const inp of [
    elSetWdInterval,
    elSetWdStall,
    elSetWdBgTask,
    elSetWdMismatch,
    elSetWdCooldown,
    elSetWdEscalated,
  ]) {
    if (!inp) continue;
    inp.addEventListener('input', () => {
      wdDirtyByUser = true;
      if (elBtnWdReset && !wdSaving) {
        elBtnWdReset.disabled = false;
      }
    });
  }
  if (elBtnWdSave) {
    elBtnWdSave.addEventListener('click', () => {
      submitWatchdogSettingsSave(false);
    });
  }
  if (elBtnWdReset) {
    elBtnWdReset.addEventListener('click', () => {
      submitWatchdogSettingsSave(true);
    });
  }
  if (elBtnWdPatrolNow) {
    elBtnWdPatrolNow.addEventListener('click', () => {
      runWatchdogManualPatrol({ triggerBtn: elBtnWdPatrolNow });
    });
  }

  // ---------- Codex CLI Environment Probe, Settings & One-Click Installer ----------
  const elCodexCard = document.getElementById('settings-codex-card');
  const elCodexStatusBadge = document.getElementById('codex-status-badge');
  const elBtnCodexRefresh = document.getElementById('btn-codex-refresh');
  const elValCodexBinStatus = document.getElementById('val-codex-bin-status');
  const elValCodexAuthStatus = document.getElementById('val-codex-auth-status');
  const elCodexLoginHintRow = document.getElementById('codex-login-hint-row');
  const elCodexLoginCmdCode = document.getElementById('codex-login-cmd-code');
  const elBtnCodexCopyLogin = document.getElementById('btn-codex-copy-login');
  const elSetCodexBinary = document.getElementById('set-codex-binary');
  const elBtnCodexSbFollow = document.getElementById('btn-codex-sb-follow');
  const elBtnCodexSbWorkspace = document.getElementById('btn-codex-sb-workspace');
  const elBtnCodexSbDanger = document.getElementById('btn-codex-sb-danger');
  const elCodexUnsupportedHint = document.getElementById('codex-unsupported-hint');
  const elBtnCodexSave = document.getElementById('btn-codex-save');
  const elBtnCodexReset = document.getElementById('btn-codex-reset');
  const elBtnCodexInstall = document.getElementById('btn-codex-install');
  const elCodexSettingsToast = document.getElementById('codex-settings-toast');
  const elCodexSettingsErr = document.getElementById('codex-settings-err');

  function clearCodexToast() {
    if (codexToastTimer) {
      clearTimeout(codexToastTimer);
      codexToastTimer = null;
    }
    if (elCodexSettingsToast) {
      elCodexSettingsToast.textContent = '';
      elCodexSettingsToast.className = 'toast';
    }
  }

  function flashCodexToast(msg, tone = 'ok', ms = 2800) {
    if (!elCodexSettingsToast) {
      flashToast(msg, tone, ms);
      return;
    }
    clearCodexToast();
    elCodexSettingsToast.textContent = String(msg || '');
    elCodexSettingsToast.className = tone === 'err' ? 'toast err' : tone === 'warn' ? 'toast warn' : 'toast';
    codexToastTimer = setTimeout(() => {
      codexToastTimer = null;
      if (elCodexSettingsToast) {
        elCodexSettingsToast.textContent = '';
        elCodexSettingsToast.className = 'toast';
      }
    }, ms);
  }

  function syncCodexSandboxButtons() {
    const t = L();
    const scopeKey = loadedSettingsData?.scopeKey || loadedSettingsData?.effective?.scopeKey || activeScopeKey || '';
    const isProj = settingsScope === 'project' && Boolean(scopeKey);
    const globalSb = loadedSettingsData?.effective?.codex?.global?.worktreeSandboxMode || 'workspace-write';
    if (elBtnCodexSbFollow) {
      elBtnCodexSbFollow.hidden = !isProj;
      elBtnCodexSbFollow.textContent = t.codexSandboxFollow(globalSb);
      const actFollow = isProj && codexDraftSandbox === 'follow';
      elBtnCodexSbFollow.classList.toggle('active', actFollow);
      elBtnCodexSbFollow.setAttribute('aria-selected', actFollow ? 'true' : 'false');
    }
    if (elBtnCodexSbWorkspace) {
      elBtnCodexSbWorkspace.textContent = t.codexSandboxWorkspace;
      const actWs = codexDraftSandbox === 'workspace-write';
      elBtnCodexSbWorkspace.classList.toggle('active', actWs);
      elBtnCodexSbWorkspace.setAttribute('aria-selected', actWs ? 'true' : 'false');
    }
    if (elBtnCodexSbDanger) {
      elBtnCodexSbDanger.textContent = t.codexSandboxDanger;
      const actDng = codexDraftSandbox === 'danger-full-access';
      elBtnCodexSbDanger.classList.toggle('active', actDng);
      elBtnCodexSbDanger.setAttribute('aria-selected', actDng ? 'true' : 'false');
    }
  }

  function renderCodexSettingsCard(syncInputs = false) {
    if (!elCodexCard) return;
    const t = L();
    const capOk = supportsCodexEngine();
    const eff = getCurrentEffectiveSettings();
    const codexEff = eff?.codex || {};
    const scopeKey = loadedSettingsData?.scopeKey || eff?.scopeKey || activeScopeKey || '';
    const isProj = settingsScope === 'project' && Boolean(scopeKey);
    const probe = lastCodexProbe;

    const hdrEl = document.getElementById('lbl-codex-hdr');
    if (hdrEl) hdrEl.textContent = t.codexHdr;
    const lblCli = document.getElementById('lbl-codex-bin-status');
    if (lblCli) lblCli.textContent = t.codexCliLabel;
    const lblAuth = document.getElementById('lbl-codex-auth-status');
    if (lblAuth) lblAuth.textContent = t.codexAuthLabel;
    const lblPath = document.getElementById('lbl-set-codex-binary');
    if (lblPath) lblPath.textContent = t.codexPathLabel;
    if (elSetCodexBinary) elSetCodexBinary.placeholder = t.codexPathPh;
    const descPath = document.getElementById('desc-set-codex-binary');
    if (descPath) descPath.textContent = t.codexPathDesc;
    const lblSbGrp = document.getElementById('lbl-codex-sandbox-grp');
    if (lblSbGrp) lblSbGrp.textContent = t.codexSandboxGrp;
    const descSb = document.getElementById('desc-codex-sandbox');
    if (descSb) descSb.textContent = t.codexSandboxDesc;

    if (elCodexStatusBadge) {
      elCodexStatusBadge.hidden = false;
      if (!capOk) {
        elCodexStatusBadge.className = 'update-badge warn';
        elCodexStatusBadge.textContent = t.codexBadgeReload;
      } else if (probe && probe.installed && probe.loginStatus?.loggedIn) {
        elCodexStatusBadge.className = 'update-badge ok';
        elCodexStatusBadge.textContent = t.codexBadgeReady;
      } else if (probe && probe.installed) {
        elCodexStatusBadge.className = 'update-badge warn';
        elCodexStatusBadge.textContent = t.codexBadgeUnauth;
      } else {
        elCodexStatusBadge.className = 'update-badge warn';
        elCodexStatusBadge.textContent = t.codexBadgeMissing;
      }
    }

    if (elValCodexBinStatus) {
      if (probe && probe.installed) {
        const verStr = probe.version ? `v${probe.version}` : 'Codex CLI';
        elValCodexBinStatus.textContent = `${verStr} (${probe.binaryPath || probe.source || 'PATH'})`;
        elValCodexBinStatus.title = probe.binaryPath || '';
      } else {
        elValCodexBinStatus.textContent = t.codexBinMissing;
        elValCodexBinStatus.title = '';
      }
    }

    if (elValCodexAuthStatus) {
      if (probe && probe.installed && probe.loginStatus?.loggedIn) {
        elValCodexAuthStatus.textContent = t.codexAuthOk(probe.loginStatus.authMode || '');
      } else if (probe && probe.installed) {
        elValCodexAuthStatus.textContent = t.codexAuthMissing;
      } else {
        elValCodexAuthStatus.textContent = t.codexBinMissing;
      }
    }

    if (elCodexLoginHintRow) {
      const showLoginHint = Boolean(probe && probe.installed && !probe.loginStatus?.loggedIn);
      elCodexLoginHintRow.hidden = !showLoginHint;
      if (elCodexLoginCmdCode) elCodexLoginCmdCode.textContent = probe?.loginCommand || 'codex login';
      if (elBtnCodexCopyLogin) elBtnCodexCopyLogin.textContent = t.codexCopyBtn;
    }

    if (elCodexUnsupportedHint) {
      elCodexUnsupportedHint.hidden = capOk;
      elCodexUnsupportedHint.textContent = capOk ? '' : t.codexUnsupportedHint;
    }

    if (elBtnCodexInstall) {
      elBtnCodexInstall.hidden = !capOk || Boolean(probe && probe.installed);
      elBtnCodexInstall.disabled = codexInstallInFlight || codexSaving;
      elBtnCodexInstall.textContent = codexInstallInFlight ? t.codexInstallWorking : t.codexInstallBtn;
    }

    if (syncInputs && !codexDirtyByUser) {
      if (elSetCodexBinary) {
        elSetCodexBinary.value = String(codexEff.binaryPath || '');
      }
      codexDraftSandbox = isProj
        ? String(codexEff.project?.worktreeSandboxMode || '') || 'follow'
        : String(codexEff.global?.worktreeSandboxMode || 'workspace-write');
    }

    if (elSetCodexBinary) {
      elSetCodexBinary.disabled = isProj || codexSaving;
    }
    syncCodexSandboxButtons();
    if (elBtnCodexSave && !codexSaving) {
      elBtnCodexSave.disabled = !capOk;
      elBtnCodexSave.textContent = t.codexSaveBtn;
    }
    if (elBtnCodexReset && !codexSaving) {
      elBtnCodexReset.textContent = isProj ? t.codexResetProjectBtn : t.codexResetGlobalBtn;
      const hasRuntimeOverride =
        codexEff && 'hasRuntimeOverride' in codexEff
          ? Boolean(codexEff.hasRuntimeOverride)
          : Boolean(codexEff?.project?.worktreeSandboxMode);
      elBtnCodexReset.disabled = !capOk || (isProj && !hasRuntimeOverride && !codexDirtyByUser);
    }
  }

  async function loadCodexProbe(forceRefresh = false) {
    if (!supportsCodexEngine()) return null;
    const isHealthyProbeData = (p) =>
      Boolean(
        p &&
          typeof p === 'object' &&
          'installed' in p &&
          p.ok !== false &&
          !p.probeError &&
          !p.loginStatus?.error,
      );
    const syncCodexProbeUi = () => {
      if (typeof syncDispatchModelSelectForState === 'function') {
        syncDispatchModelSelectForState({ onlyIfChanged: true });
      } else if (typeof populateDispatchModelSelect === 'function') {
        populateDispatchModelSelect();
      }
      if (settingsScreenOpen) {
        if (typeof renderSettingsScreen === 'function') {
          renderSettingsScreen(false);
        } else if (typeof renderCodexSettingsCard === 'function') {
          renderCodexSettingsCard(!codexDirtyByUser);
        }
      }
      if (
        modelMenuOpen &&
        openThreadObj &&
        typeof isCodexThread === 'function' &&
        isCodexThread(openThreadObj) &&
        typeof renderModelMenu === 'function'
      ) {
        renderModelMenu();
      }
    };
    const cacheTtlMs = 60_000;
    const loadedAt = typeof codexProbeLoadedAt !== 'undefined' ? Number(codexProbeLoadedAt) || 0 : 0;
    if (
      !forceRefresh &&
      isHealthyProbeData(lastCodexProbe) &&
      loadedAt > 0 &&
      Date.now() - loadedAt < cacheTtlMs
    ) {
      syncCodexProbeUi();
      return lastCodexProbe;
    }
    if (codexProbeInFlight && !forceRefresh) return codexProbeInFlight;
    const seq = typeof codexProbeReqSeq !== 'undefined' ? ++codexProbeReqSeq : 0;
    const isLatestReq = () => typeof codexProbeReqSeq === 'undefined' || seq === codexProbeReqSeq;
    codexProbeLoading = true;
    const req = (async () => {
      try {
        const qs = new URLSearchParams(forceRefresh ? { refresh: '1' } : {});
        const url = `/api/codex_probe${qs.toString() ? `?${qs}` : ''}`;
        const { data } = await fetchJsonWithTimeout(
          url,
          { method: 'GET' },
          { timeoutMs: API_READ_TIMEOUT_MS },
        );
        if (!isLatestReq()) {
          return lastCodexProbe || data;
        }
        if (data?.locale) applyLocale(data.locale);
        inspectServerInfo(data, { expectServerInfo: false });
        if (data && typeof data === 'object' && 'installed' in data) {
          lastCodexProbe = data;
          if (typeof codexProbeLoadedAt !== 'undefined') {
            codexProbeLoadedAt = isHealthyProbeData(data) ? Date.now() : 0;
          }
          syncCodexProbeUi();
        }
        return data;
      } catch {
        return null;
      } finally {
        if (isLatestReq()) {
          codexProbeLoading = false;
        }
        if (codexProbeInFlight === req) {
          codexProbeInFlight = null;
        }
      }
    })();
    codexProbeInFlight = req;
    return req;
  }

  function openCodexDangerSandboxModal(triggerBtn = null) {
    if (typeof resetExtraModalBoxes === 'function') resetExtraModalBoxes();
    const t = L();
    if (triggerBtn) triggerBtn.disabled = true;
    activeModalCtx = {
      mode: 'codex_danger_sandbox',
      busy: false,
      triggerBtn: triggerBtn || null,
    };
    elModalTitle.textContent = t.codexDangerModalTitle;
    elModalThread.textContent = '';
    elModalWtInfo.textContent = '';
    if (elModalRebindBox) elModalRebindBox.hidden = true;
    if (elModalCodexCopyRow) elModalCodexCopyRow.hidden = true;
    elModalWarn.hidden = false;
    elModalWarn.textContent = t.codexDangerModalWarn;
    elModalRemoveRow.hidden = true;
    elModalBranchRow.hidden = true;
    elModalForceRow.hidden = true;
    elModalErr.hidden = true;
    elModalErr.textContent = '';
    elModalConfirm.disabled = false;
    elModalCancel.disabled = false;
    elModalClose.disabled = false;
    elModalCancel.textContent = t.fCancel;
    syncModalConfirmButton();
    elModalBackdrop.hidden = false;
  }

  function openCodexInstallModal(triggerBtn = null) {
    const t = L();
    if (!supportsCodexEngine()) {
      flashToast(t.codexUnsupportedHint, 'warn', 4200);
      return;
    }
    if (typeof resetExtraModalBoxes === 'function') resetExtraModalBoxes();
    if (triggerBtn) triggerBtn.disabled = true;
    activeModalCtx = {
      mode: 'codex_install',
      busy: false,
      triggerBtn: triggerBtn || null,
    };
    elModalTitle.textContent = t.codexInstallModalTitle;
    elModalThread.textContent = 'npm install -g @openai/codex';
    elModalWtInfo.textContent = t.codexInstallModalInfo('npm install -g @openai/codex');
    if (elModalRebindBox) elModalRebindBox.hidden = true;
    if (elModalCodexCopyRow) elModalCodexCopyRow.hidden = true;
    elModalWarn.hidden = true;
    elModalWarn.textContent = '';
    elModalRemoveRow.hidden = true;
    elModalBranchRow.hidden = true;
    elModalForceRow.hidden = true;
    elModalErr.hidden = true;
    elModalErr.textContent = '';
    elModalConfirm.disabled = codexInstallInFlight;
    elModalCancel.disabled = false;
    elModalClose.disabled = false;
    elModalCancel.textContent = t.fCancel;
    syncModalConfirmButton();
    elModalBackdrop.hidden = false;
  }

  async function submitCodexSettingsSave(reset = false) {
    if (codexSaving) return;
    const t = L();
    if (!supportsCodexEngine()) {
      flashCodexToast(t.codexUnsupportedHint, 'warn', 3600);
      return;
    }
    const scopeKey =
      loadedSettingsData?.scopeKey || loadedSettingsData?.effective?.scopeKey || activeScopeKey || '';
    const activeScope = settingsScope === 'project' && scopeKey ? 'project' : 'global';
    const prevBinaryPath = String(loadedSettingsData?.effective?.codex?.binaryPath || '').trim();

    codexSaving = true;
    clearCodexToast();
    if (elCodexSettingsErr) {
      elCodexSettingsErr.hidden = true;
      elCodexSettingsErr.textContent = '';
    }
    if (elBtnCodexSave) {
      elBtnCodexSave.disabled = true;
      if (!reset) elBtnCodexSave.textContent = t.codexSavingBtn;
    }
    if (elBtnCodexReset) elBtnCodexReset.disabled = true;

    try {
      await syncHostConversationScope();
      const payload = buildScopePayload({
        scope: activeScope,
        section: reset ? 'codex_runtime' : 'codex',
        ...(scopeKey ? { workspaceKey: scopeKey } : {}),
        reset,
      });
      if (!reset) {
        const codexCfg = {
          worktreeSandboxMode:
            activeScope === 'project' && codexDraftSandbox === 'follow'
              ? ''
              : codexDraftSandbox || 'workspace-write',
        };
        if (activeScope === 'global' && elSetCodexBinary) {
          codexCfg.binaryPath = String(elSetCodexBinary.value || '').trim();
        }
        payload.codex = codexCfg;
      }

      const res = await postApi(
        '/api/settings_save',
        '/api/settings_save_get',
        payload,
        { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true },
      );
      if (!res?.ok) {
        const msg = res?.error || t.codexSaveErr;
        if (elCodexSettingsErr) {
          elCodexSettingsErr.hidden = false;
          elCodexSettingsErr.textContent = msg;
        }
        flashCodexToast(msg, 'err', 3600);
        return;
      }
      loadedSettingsData = {
        settings: res.settings,
        effective: res.effective,
        scopeKey: res.scopeKey || res.effective?.scopeKey || scopeKey,
        coordinatorModelDisplayName:
          res.coordinatorModelDisplayName || res.effective?.coordinatorModelDisplayName || '',
        coordinatorModel: res.coordinatorModel || res.effective?.coordinatorModel || '',
      };
      codexDirtyByUser = false;
      if (typeof syncDispatchModelSelectForState === 'function') {
        syncDispatchModelSelectForState({ onlyIfChanged: true });
      } else if (typeof populateDispatchModelSelect === 'function') {
        populateDispatchModelSelect();
      }
      renderCodexSettingsCard(true);
      if (settingsScreenOpen && typeof renderSettingsScreen === 'function') {
        renderSettingsScreen(false);
      }
      const nextBinaryPath = String(res.effective?.codex?.binaryPath || '').trim();
      if (reset || nextBinaryPath !== prevBinaryPath) {
        if (typeof codexProbeLoadedAt !== 'undefined') {
          codexProbeLoadedAt = 0;
        }
        loadCodexProbe(true);
      }
      flashCodexToast(
        reset
          ? activeScope === 'project'
            ? t.codexClearedProjToast
            : t.codexResetToast
          : t.codexSavedToast,
      );
    } catch (err) {
      const msg = err?.message || t.codexSaveErr;
      if (elCodexSettingsErr) {
        elCodexSettingsErr.hidden = false;
        elCodexSettingsErr.textContent = msg;
      }
      flashCodexToast(msg, 'err', 3600);
    } finally {
      codexSaving = false;
      renderCodexSettingsCard(false);
    }
  }

  if (elBtnCodexRefresh) {
    elBtnCodexRefresh.addEventListener('click', async () => {
      elBtnCodexRefresh.disabled = true;
      elBtnCodexRefresh.classList.add('spinning');
      try {
        await loadCodexProbe(true);
      } finally {
        elBtnCodexRefresh.disabled = false;
        elBtnCodexRefresh.classList.remove('spinning');
      }
    });
  }
  if (elBtnCodexCopyLogin) {
    elBtnCodexCopyLogin.addEventListener('click', () => {
      const cmd = lastCodexProbe?.loginCommand || 'codex login';
      copyText(cmd, '');
      elBtnCodexCopyLogin.textContent = L().codexCopyDoneBtn;
      setTimeout(() => {
        if (elBtnCodexCopyLogin) elBtnCodexCopyLogin.textContent = L().codexCopyBtn;
      }, 1400);
    });
  }
  if (elSetCodexBinary) {
    elSetCodexBinary.addEventListener('input', () => {
      codexDirtyByUser = true;
    });
  }
  if (elBtnCodexSbFollow) {
    elBtnCodexSbFollow.addEventListener('click', () => {
      codexDraftSandbox = 'follow';
      codexDirtyByUser = true;
      syncCodexSandboxButtons();
      renderCodexSettingsCard(false);
    });
  }
  if (elBtnCodexSbWorkspace) {
    elBtnCodexSbWorkspace.addEventListener('click', () => {
      codexDraftSandbox = 'workspace-write';
      codexDirtyByUser = true;
      syncCodexSandboxButtons();
      renderCodexSettingsCard(false);
    });
  }
  if (elBtnCodexSbDanger) {
    elBtnCodexSbDanger.addEventListener('click', () => {
      if (codexDraftSandbox === 'danger-full-access') return;
      openCodexDangerSandboxModal(elBtnCodexSbDanger);
    });
  }
  if (elBtnCodexSave) {
    elBtnCodexSave.addEventListener('click', () => {
      submitCodexSettingsSave(false);
    });
  }
  if (elBtnCodexReset) {
    elBtnCodexReset.addEventListener('click', () => {
      submitCodexSettingsSave(true);
    });
  }
  if (elBtnCodexInstall) {
    elBtnCodexInstall.addEventListener('click', () => {
      openCodexInstallModal(elBtnCodexInstall);
    });
  }

  // ---------- Plugin Version & Update Checker ----------
  function renderUpdateStatusNotice() {
    if (!elUpdateStatusMsg) return;
    const text = String(updateStatusNotice?.text || '');
    const tone = updateStatusNotice?.tone || 'ok';
    elUpdateStatusMsg.className =
      tone === 'err'
        ? 'toast update-toast err'
        : tone === 'warn'
          ? 'toast update-toast warn'
          : 'toast update-toast';
    elUpdateStatusMsg.textContent = text;
    elUpdateStatusMsg.title = text;
  }

  function clearUpdateCardNotice() {
    if (updateStatusTimer) {
      clearTimeout(updateStatusTimer);
      updateStatusTimer = null;
    }
    updateCardError = '';
    updateStatusNotice = { text: '', tone: 'ok' };
    renderUpdateStatusNotice();
  }

  function setUpdateCardNotice(msg, tone = 'ok', durationMs = 3600) {
    if (updateStatusTimer) {
      clearTimeout(updateStatusTimer);
      updateStatusTimer = null;
    }
    const text = String(msg || '').trim();
    if (tone === 'err') {
      updateCardError = text;
      updateStatusNotice = { text: '', tone: 'ok' };
      renderUpdateStatusNotice();
      if (elUpdateErr) {
        elUpdateErr.hidden = !text;
        elUpdateErr.textContent = text;
      }
      return;
    }
    updateCardError = '';
    updateStatusNotice = { text, tone };
    renderUpdateStatusNotice();
    if (text && durationMs > 0) {
      updateStatusTimer = setTimeout(() => {
        updateStatusTimer = null;
        updateStatusNotice = { text: '', tone: 'ok' };
        renderUpdateStatusNotice();
      }, durationMs);
    }
  }

  let boardDriftCollapsed = false;
  let lastBoardDriftKey = '';

  function getBoardDriftDom() {
    const byId = (id) => (typeof document !== 'undefined' ? document.getElementById(id) : null);
    return {
      pill: typeof elBoardDriftPill !== 'undefined' ? elBoardDriftPill : byId('btn-board-drift-pill'),
      pillLabel:
        typeof elLblBoardDriftPill !== 'undefined'
          ? elLblBoardDriftPill
          : byId('lbl-board-drift-pill'),
      banner:
        typeof elBoardDriftBanner !== 'undefined' ? elBoardDriftBanner : byId('board-drift-banner'),
      title:
        typeof elBoardDriftTitle !== 'undefined' ? elBoardDriftTitle : byId('board-drift-title'),
      desc: typeof elBoardDriftDesc !== 'undefined' ? elBoardDriftDesc : byId('board-drift-desc'),
      detailsBtn:
        typeof elBtnBoardDriftDetails !== 'undefined'
          ? elBtnBoardDriftDetails
          : byId('btn-board-drift-details'),
      collapseBtn:
        typeof elBtnBoardDriftCollapse !== 'undefined'
          ? elBtnBoardDriftCollapse
          : byId('btn-board-drift-collapse'),
    };
  }

  function getActiveReloadNoticeState() {
    const appliedVer = String(pluginUpdateAppliedVersion || '').trim();
    const mismatch = backendVersionMismatch || null;
    if (!appliedVer && !mismatch) return null;
    const mismatchKey =
      typeof buildBackendMismatchSignature === 'function'
        ? buildBackendMismatchSignature(mismatch)
        : mismatch
          ? `${mismatch.kind || ''}|${mismatch.startedVersion || ''}|${mismatch.diskVersion || ''}|${mismatch.diskFingerprint || ''}`
          : '';
    return {
      appliedVer,
      mismatch,
      isAppliedOnly: Boolean(
        appliedVer && mismatch?.kind !== 'stale_backend' && mismatch?.kind !== 'stale_frontend',
      ),
      key: `${appliedVer}::${mismatchKey}`,
    };
  }

  function renderBoardDriftNotice() {
    const dom = getBoardDriftDom();
    const notice = getActiveReloadNoticeState();
    const t = L();
    if (!notice) {
      lastBoardDriftKey = '';
      boardDriftCollapsed = false;
      if (dom.banner) {
        dom.banner.hidden = true;
        dom.banner.classList?.remove?.('is-applied');
      }
      if (dom.pill) {
        dom.pill.hidden = true;
        dom.pill.classList?.remove?.('is-applied');
      }
      if (dom.title) dom.title.textContent = '';
      if (dom.desc) dom.desc.textContent = '';
      return;
    }

    if (notice.key !== lastBoardDriftKey) {
      lastBoardDriftKey = notice.key;
      boardDriftCollapsed = false;
    }

    const titleText = t.boardDriftBannerTitle(notice.mismatch, notice.appliedVer);
    const descText = t.boardDriftBannerDesc(notice.mismatch, notice.appliedVer);

    if (dom.pillLabel) dom.pillLabel.textContent = t.boardDriftPillLabel;
    if (dom.pill) {
      dom.pill.hidden = !boardDriftCollapsed;
      dom.pill.classList?.toggle?.('is-applied', notice.isAppliedOnly);
      dom.pill.title = t.boardDriftPillTip;
      dom.pill.setAttribute?.('aria-label', t.boardDriftPillTip);
      dom.pill.setAttribute?.('aria-expanded', boardDriftCollapsed ? 'false' : 'true');
    }

    if (dom.title) dom.title.textContent = titleText;
    if (dom.desc) dom.desc.textContent = descText;
    if (dom.detailsBtn) dom.detailsBtn.textContent = t.boardDriftDetailsBtn;
    if (dom.collapseBtn) {
      dom.collapseBtn.title = t.boardDriftCollapseTip;
      dom.collapseBtn.setAttribute?.('aria-label', t.boardDriftCollapseTip);
    }
    if (dom.banner) {
      dom.banner.hidden = boardDriftCollapsed;
      dom.banner.classList?.toggle?.('is-applied', notice.isAppliedOnly);
    }
  }

  function setBoardDriftCollapsed(collapsed) {
    boardDriftCollapsed = Boolean(collapsed);
    renderBoardDriftNotice();
  }

  function syncSettingsUpdateDot() {
    if (!elBtnSettings) return;
    const t = L();
    const hasUpdate = Boolean(pluginUpdateState?.hasUpdate);
    const needsReload = Boolean(pluginUpdateAppliedVersion || backendVersionMismatch);
    const showDot = hasUpdate || needsReload;
    if (elSettingsUpdateDot) {
      elSettingsUpdateDot.hidden = !showDot;
      elSettingsUpdateDot.classList?.toggle?.('is-warn', Boolean(needsReload && !hasUpdate));
    }
    const tip = needsReload
      ? t.settingsTipReloadRequired
      : hasUpdate
        ? t.settingsTipWithUpdate(pluginUpdateState?.targetVersion || '')
        : t.settingsTip;
    elBtnSettings.title = tip;
    elBtnSettings.setAttribute('aria-label', tip);
  }

  function sanitizeGithubReleaseUrl(rawUrl) {
    const raw = String(rawUrl || '').trim();
    if (!raw || raw.length > 2048 || /[\x00-\x20\x7f"'<>\\]/.test(raw)) return '';
    if (typeof URL === 'function') {
      try {
        const parsed = new URL(raw);
        if (parsed.protocol !== 'https:') return '';
        if (parsed.hostname.toLowerCase() !== 'github.com') return '';
        if (parsed.port) return '';
        if (parsed.username || parsed.password) return '';
        if (!parsed.pathname || parsed.pathname === '/') return '';
        return parsed.toString();
      } catch {
        return '';
      }
    }
    if (
      /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^\s"'<>?#]*)*(?:[?#][^\s"'<>]*)?$/i.test(
        raw,
      )
    ) {
      return raw;
    }
    return '';
  }

  function selectLocalizedReleaseNotes(
    st,
    locale = typeof curLocale === 'string' ? curLocale : 'en',
  ) {
    const empty = {
      hasNotes: false,
      text: '',
      tag: '',
      name: '',
      url: '',
      isPrerelease: false,
      publishedAt: '',
    };
    if (!st || st.releaseNotesSource !== 'github_release') return empty;
    const byLang =
      st.releaseNotesByLang && typeof st.releaseNotesByLang === 'object'
        ? st.releaseNotesByLang
        : {};
    const enText = String(byLang.en || '').trim();
    const zhText = String(byLang.zh || '').trim();
    const bodyText = String(st.releaseBody || '').trim();
    const isZh = locale === 'zh-CN' || locale === 'zh-TW';
    const text = isZh ? zhText || enText || bodyText : enText || zhText || bodyText;
    if (!text) return empty;
    return {
      hasNotes: true,
      text,
      tag: String(st.releaseTag || st.latestTag || '').trim(),
      name: String(st.releaseName || '').trim(),
      url: sanitizeGithubReleaseUrl(st.releaseUrl),
      isPrerelease: Boolean(st.releaseIsPrerelease),
      publishedAt: String(st.releasePublishedAt || '').trim(),
    };
  }

  function renderReleaseNotesHtml(md) {
    const text = String(md || '').trim();
    if (!text) return '';
    if (typeof renderMarkdown === 'function') {
      return renderMarkdown(text);
    }
    return `<p>${esc(text).replace(/\n+/g, '<br>')}</p>`;
  }

  function renderReleaseNotesSection(ids, releaseNotes, t) {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') {
      return false;
    }
    const box = document.getElementById(ids.box);
    const bodyEl = document.getElementById(ids.body);
    const labelEl = document.getElementById(ids.label);
    const tagEl = document.getElementById(ids.tag);
    const preEl = document.getElementById(ids.pre);
    const linkEl = document.getElementById(ids.link);

    if (!releaseNotes?.hasNotes) {
      if (box) box.hidden = true;
      if (bodyEl) bodyEl.innerHTML = '';
      if (tagEl) {
        tagEl.hidden = true;
        tagEl.textContent = '';
      }
      if (preEl) preEl.hidden = true;
      if (linkEl) {
        linkEl.hidden = true;
        linkEl.removeAttribute?.('href');
        linkEl.href = '';
      }
      return false;
    }

    if (labelEl) labelEl.textContent = t.updateReleaseNotesTitle;
    if (tagEl) {
      tagEl.hidden = !releaseNotes.tag;
      tagEl.textContent = releaseNotes.tag;
      if (releaseNotes.name) tagEl.title = releaseNotes.name;
    }
    if (preEl) {
      preEl.hidden = !releaseNotes.isPrerelease;
      if (releaseNotes.isPrerelease) preEl.textContent = t.updateReleasePreBadge;
    }
    if (linkEl) {
      const safeUrl = sanitizeGithubReleaseUrl(releaseNotes.url);
      linkEl.hidden = !safeUrl;
      if (safeUrl) {
        linkEl.href = safeUrl;
        linkEl.textContent = t.updateReleaseNotesLink;
      } else {
        linkEl.removeAttribute?.('href');
        linkEl.href = '';
      }
    }
    if (bodyEl) {
      bodyEl.innerHTML = renderReleaseNotesHtml(releaseNotes.text);
      if (typeof bindStreamInteractiveElements === 'function') {
        bindStreamInteractiveElements(bodyEl);
      }
    }
    if (box) box.hidden = false;
    return true;
  }

  function renderUpdateCard() {
    if (!elUpdateCard) return;
    const t = L();
    const st = pluginUpdateState;
    const mismatch = backendVersionMismatch;
    const staleWithoutStatus = Boolean(mismatch && !st);
    const activeChannel = st ? (st.channel === 'dev' ? 'dev' : 'stable') : '';
    const isGit = st ? Boolean(st.isGitInstall) : true;
    const isDirty = Boolean(isGit && st?.isDirty);
    const hasChecked = Boolean(st?.checkedAt);
    const busy = pluginUpdateChecking || pluginUpdateApplying;

    const lblHdr = document.getElementById('lbl-update-hdr');
    if (lblHdr) lblHdr.textContent = t.updateHdr;
    const lblChan = document.getElementById('lbl-update-channel');
    if (lblChan) lblChan.textContent = t.updateChannelLabel;
    if (elBtnChannelStable && elBtnChannelDev) {
      elBtnChannelStable.textContent = t.updateChannelStable;
      elBtnChannelDev.textContent = t.updateChannelDev;
      const stableActive = !staleWithoutStatus && (activeChannel === 'stable' || (!activeChannel && !mismatch));
      const devActive = !staleWithoutStatus && activeChannel === 'dev';
      elBtnChannelStable.classList.toggle('active', stableActive);
      elBtnChannelDev.classList.toggle('active', devActive);
      elBtnChannelStable.setAttribute('aria-selected', stableActive ? 'true' : 'false');
      elBtnChannelDev.setAttribute('aria-selected', devActive ? 'true' : 'false');
      elBtnChannelStable.disabled = busy || staleWithoutStatus;
      elBtnChannelDev.disabled = busy || staleWithoutStatus;
    }
    const descChan = document.getElementById('desc-update-channel');
    if (descChan) {
      if (staleWithoutStatus) {
        descChan.textContent = t.updateChannelMismatchHint;
      } else {
        descChan.textContent =
          activeChannel === 'dev' ? t.updateChannelHintDev : t.updateChannelHintStable;
      }
    }

    if (elUpdateBadge) {
      elUpdateBadge.hidden = false;
      if (pluginUpdateChecking || st?.checking) {
        elUpdateBadge.className = 'update-badge';
        elUpdateBadge.textContent = t.updateBadgeChecking;
      } else if (mismatch || pluginUpdateAppliedVersion) {
        elUpdateBadge.className = 'update-badge warn';
        elUpdateBadge.textContent = t.updateBadgeReloadRequired;
      } else if (isDirty) {
        elUpdateBadge.className = 'update-badge warn';
        elUpdateBadge.textContent = t.updateBadgeDirty;
      } else if (st?.offline) {
        elUpdateBadge.className = 'update-badge err';
        elUpdateBadge.textContent = t.updateBadgeOffline;
      } else if (st?.hasUpdate) {
        elUpdateBadge.className = 'update-badge avail';
        elUpdateBadge.textContent = t.updateBadgeAvailable;
      } else if (st?.channelMismatch && isGit) {
        elUpdateBadge.className = 'update-badge warn';
        elUpdateBadge.textContent = t.updateBadgeSwitch;
      } else if (hasChecked && st?.ok !== false) {
        elUpdateBadge.className = 'update-badge ok';
        elUpdateBadge.textContent = t.updateBadgeUpToDate;
      } else {
        elUpdateBadge.className = 'update-badge';
        elUpdateBadge.textContent = t.updateBadgeUnchecked;
      }
    }

    const lblCur = document.getElementById('lbl-update-current');
    if (lblCur) lblCur.textContent = t.updateCurrentLabel;
    const valCur = document.getElementById('val-update-current');
    if (valCur) {
      const curPills = [];
      const srvInfo = typeof lastServerInfoSnapshot !== 'undefined' ? lastServerInfoSnapshot : null;
      const bootAnchor = typeof clientBootAnchor !== 'undefined' ? clientBootAnchor : null;
      const needsReload = Boolean(mismatch || pluginUpdateAppliedVersion);
      const runningVer = String(
        mismatch?.startedVersion || srvInfo?.startedVersion || bootAnchor?.startedVersion || '',
      ).trim();
      const diskVer = String(
        st?.currentVersion ||
          mismatch?.diskVersion ||
          srvInfo?.diskVersion ||
          pluginUpdateAppliedVersion ||
          '',
      ).trim();
      const runningSha = String(
        mismatch?.startedGitSha || srvInfo?.startedGitSha || bootAnchor?.startedGitSha || '',
      ).trim();
      const diskSha = String(st?.currentShortSha || mismatch?.diskGitSha || '').trim();
      const sameSha =
        !runningSha ||
        !diskSha ||
        (typeof isSameGitShaPrefix === 'function'
          ? isSameGitShaPrefix(runningSha, diskSha)
          : runningSha.toLowerCase().startsWith(diskSha.toLowerCase()) ||
            diskSha.toLowerCase().startsWith(runningSha.toLowerCase()));

      if (needsReload && runningVer && diskVer && runningVer !== diskVer) {
        curPills.push(
          `<span class="update-pill warn">v${esc(runningVer)} -> v${esc(diskVer)}</span>`,
        );
      } else if (st?.currentVersion) {
        curPills.push(`<span class="update-pill">v${esc(st.currentVersion)}</span>`);
      } else if (runningVer || diskVer) {
        curPills.push(`<span class="update-pill">v${esc(runningVer || diskVer)}</span>`);
      }
      if (st) {
        if (isGit) {
          const branchLabel = st.currentBranch || t.updateBranchDetached;
          curPills.push(`<span class="update-pill">${esc(branchLabel)}</span>`);
          if (needsReload && runningSha && diskSha && !sameSha) {
            curPills.push(
              `<span class="update-pill warn">${esc(runningSha)} -> ${esc(diskSha)}</span>`,
            );
          } else if (st.currentShortSha) {
            curPills.push(`<span class="update-pill">${esc(st.currentShortSha)}</span>`);
          }
        } else {
          curPills.push(`<span class="update-pill">${esc(t.updateInstallRelease)}</span>`);
        }
      } else if (needsReload && runningSha && diskSha && !sameSha) {
        curPills.push(
          `<span class="update-pill warn">${esc(runningSha)} -> ${esc(diskSha)}</span>`,
        );
      }
      valCur.innerHTML = curPills.join('');
    }

    const rowTarget = document.getElementById('row-update-target');
    const lblTgt = document.getElementById('lbl-update-target');
    const valTgt = document.getElementById('val-update-target');
    if (lblTgt) lblTgt.textContent = t.updateTargetLabel;
    const showTarget = Boolean(
      st && (st.targetVersion || st.targetShortSha || st.channelMismatch || st.behindCount > 0),
    );
    if (rowTarget) rowTarget.hidden = !showTarget;
    if (valTgt && showTarget) {
      const tgtPills = [];
      if (st.targetVersion) {
        tgtPills.push(
          `<span class="update-pill${st.hasUpdate ? ' accent' : ''}">v${esc(st.targetVersion)}</span>`,
        );
      }
      if (isGit && st.targetRef) {
        tgtPills.push(`<span class="update-pill">${esc(st.targetRef)}</span>`);
      }
      if (isGit && st.targetShortSha) {
        tgtPills.push(`<span class="update-pill">${esc(st.targetShortSha)}</span>`);
      }
      if (isGit && st.behindCount > 0) {
        tgtPills.push(
          `<span class="update-pill accent">${esc(t.updateBehindCommits(st.behindCount))}</span>`,
        );
      } else if (isGit && st.channelMismatch && st.targetBranch) {
        tgtPills.push(
          `<span class="update-pill warn">${esc(t.updateSwitchBranchHint(st.currentBranch, st.targetBranch))}</span>`,
        );
      }
      valTgt.innerHTML = tgtPills.join('');
    }

    const releaseNotes = selectLocalizedReleaseNotes(st);
    const showingReleaseNotes = renderReleaseNotesSection(
      {
        box: 'update-release-notes',
        body: 'update-release-notes-body',
        label: 'update-release-notes-label',
        tag: 'update-release-notes-tag',
        pre: 'update-release-notes-pre',
        link: 'update-release-notes-link',
      },
      releaseNotes,
      t,
    );

    const elSummary = document.getElementById('update-summary-text');
    if (elSummary) {
      const summaryText = showingReleaseNotes ? '' : String(st?.summary || '').trim();
      elSummary.hidden = !summaryText;
      elSummary.textContent = summaryText;
    }

    const elCommits = document.getElementById('update-commits-list');
    if (elCommits) {
      const commits =
        (!showingReleaseNotes || Boolean(st?.hasCommitsBeyondRelease)) &&
        Array.isArray(st?.recentCommits)
          ? st.recentCommits
          : [];
      elCommits.hidden = commits.length === 0;
      elCommits.innerHTML = commits.map((c) => `<li title="${esc(c)}">${esc(c)}</li>`).join('');
    }

    const elChecked = document.getElementById('update-checked-meta');
    if (elChecked) {
      elChecked.textContent = staleWithoutStatus
        ? t.updateChannelMismatchHint
        : st?.checkedAt
          ? t.updateCheckedAgo(relTimeAgo(st.checkedAt))
          : t.updateNotCheckedYet;
    }

    if (elUpdateDirtyWarn) {
      elUpdateDirtyWarn.hidden = !isDirty;
      if (isDirty) {
        elUpdateDirtyWarn.textContent = t.updateDirtyWarn(st?.dirtyCount || 1);
      }
    }

    if (elUpdateNonGitHint) {
      elUpdateNonGitHint.hidden = !st || isGit;
      if (st && !isGit) {
        elUpdateNonGitHint.textContent = t.updateNonGitHint;
      }
    }

    if (elUpdateReloadBanner) {
      if (
        pluginUpdateAppliedVersion &&
        mismatch?.kind !== 'stale_backend' &&
        mismatch?.kind !== 'stale_frontend'
      ) {
        elUpdateReloadBanner.hidden = false;
        elUpdateReloadBanner.classList.remove('warn');
        elUpdateReloadBanner.textContent = t.updateReloadBanner(pluginUpdateAppliedVersion);
      } else if (mismatch) {
        elUpdateReloadBanner.hidden = false;
        elUpdateReloadBanner.classList.add('warn');
        elUpdateReloadBanner.textContent = t.updateBackendMismatchBanner(
          mismatch.startedVersion || '',
          mismatch.diskVersion || '',
          mismatch,
        );
      } else {
        elUpdateReloadBanner.hidden = true;
        elUpdateReloadBanner.classList.remove('warn');
        elUpdateReloadBanner.textContent = '';
      }
    }

    if (elUpdateErr) {
      const statusErr = st && st.ok === false && st.error ? String(st.error) : '';
      const errText = updateCardError || statusErr;
      const redundantWithBanner = Boolean(
        mismatch && !pluginUpdateAppliedVersion && errText === t.sidecarMismatchErr,
      );
      elUpdateErr.hidden = !errText || redundantWithBanner;
      elUpdateErr.textContent = redundantWithBanner ? '' : errText;
    }

    renderUpdateStatusNotice();

    if (elBtnUpdateCheck) {
      elBtnUpdateCheck.disabled = busy;
      elBtnUpdateCheck.textContent = pluginUpdateChecking ? t.updateCheckingBtn : t.updateCheckBtn;
    }

    if (elBtnUpdateApply) {
      const showApply = Boolean(st && isGit && st.canApplyUpdate && !staleWithoutStatus);
      elBtnUpdateApply.hidden = !showApply;
      elBtnUpdateApply.disabled = busy || isDirty;
      elBtnUpdateApply.textContent = pluginUpdateApplying
        ? t.updateApplyingBtn
        : st?.channelMismatch && !st?.hasUpdate
          ? t.updateSwitchApplyBtn
          : t.updateApplyBtn;
      elBtnUpdateApply.title = isDirty ? t.updateDirtyWarn(st?.dirtyCount || 1) : '';
    }

    if (elBtnUpdateRelease) {
      const safeReleaseUrl = sanitizeGithubReleaseUrl(st?.releaseUrl);
      const showRelease = Boolean(st && !isGit && safeReleaseUrl);
      elBtnUpdateRelease.hidden = !showRelease;
      if (showRelease) {
        elBtnUpdateRelease.href = safeReleaseUrl;
        elBtnUpdateRelease.textContent = t.updateReleaseBtn;
        elBtnUpdateRelease.className = st.hasUpdate ? 'btn-link-primary' : 'btn-link-secondary';
      } else {
        elBtnUpdateRelease.removeAttribute?.('href');
        elBtnUpdateRelease.href = '';
      }
    }
  }

  async function loadPluginUpdateStatus({ bg = true, retryCount = 0 } = {}) {
    if (pluginUpdatePollTimer) {
      clearTimeout(pluginUpdatePollTimer);
      pluginUpdatePollTimer = null;
    }
    const qs = new URLSearchParams({ bg: bg ? '1' : '0' });
    const url = `/api/update_status?${qs}`;
    try {
      const { data } = await fetchJsonWithTimeout(
        url,
        { method: 'GET' },
        { timeoutMs: API_READ_TIMEOUT_MS },
      );
      if (data?.locale) applyLocale(data.locale);
      const hasUpdatePayload = Boolean(
        data && typeof data === 'object' && ('currentVersion' in data || 'hasUpdate' in data),
      );
      if (hasUpdatePayload) {
        const prevCheckedAt = pluginUpdateState?.checkedAt || '';
        pluginUpdateState = data;
        if (data.ok === false && data.error) {
          updateCardError = String(data.error);
        } else if (!bg || (data.checkedAt && data.checkedAt !== prevCheckedAt)) {
          updateCardError = '';
        }
      }
      inspectServerInfo(data, { expectServerInfo: true });
      if (hasUpdatePayload) {
        syncSettingsUpdateDot();
        if (settingsScreenOpen) renderUpdateCard();
        if (data.checking && retryCount < 3) {
          pluginUpdatePollTimer = setTimeout(() => {
            loadPluginUpdateStatus({ bg: false, retryCount: retryCount + 1 });
          }, 2500);
        }
      }
    } catch (err) {
      if (err?.isBackendMismatch) {
        markStaleBackendMismatch(err.code || 'route_not_found');
        updateCardError = err.message || L().sidecarMismatchErr;
        if (settingsScreenOpen) renderUpdateCard();
      } else if (!pluginUpdateState && settingsScreenOpen && err?.message) {
        updateCardError = err.message;
        renderUpdateCard();
      }
    }
  }

  async function runManualUpdateCheck(channelOverride = '') {
    if (pluginUpdateChecking || pluginUpdateApplying) return;
    const t = L();
    pluginUpdateChecking = true;
    clearUpdateCardNotice();
    renderUpdateCard();
    try {
      const payload = { force: true, persistChannel: true };
      if (channelOverride) payload.channel = channelOverride;
      const res = await postApi(
        '/api/update_check',
        '/api/update_check_get',
        payload,
        { timeoutMs: API_UPDATE_TIMEOUT_MS, expectServerInfo: true },
      );
      if (res && typeof res === 'object') {
        pluginUpdateState = res;
      }
      syncSettingsUpdateDot();
      if (res?.ok === false) {
        setUpdateCardNotice(res.error || t.updateToastCheckErr, 'err');
      } else if (res?.hasUpdate) {
        setUpdateCardNotice(t.updateToastAvailable(res.targetVersion || ''), 'ok', 3600);
      } else if (backendVersionMismatch || pluginUpdateAppliedVersion) {
        setUpdateCardNotice(t.updateToastReloadRequired, 'warn', 4200);
      } else {
        setUpdateCardNotice(t.updateToastUpToDate, 'ok', 2800);
      }
    } catch (err) {
      if (err?.isBackendMismatch) {
        markStaleBackendMismatch(err.code || 'route_not_found');
      }
      setUpdateCardNotice(err?.message || t.updateToastCheckErr, 'err');
    } finally {
      pluginUpdateChecking = false;
      renderUpdateCard();
    }
  }

  function openPluginUpdateModal(triggerBtn = null) {
    const st = pluginUpdateState;
    if (!st || !st.isGitInstall || st.isDirty || pluginUpdateApplying) return;
    if (typeof resetExtraModalBoxes === 'function') resetExtraModalBoxes();
    const targetChannel = st.channel === 'dev' ? 'dev' : 'stable';

    activeModalCtx = {
      mode: 'plugin_update',
      channel: targetChannel,
      triggerBtn,
      busy: false,
      onDone: null,
    };

    renderPluginUpdateModalContent();

    elModalRemoveRow.hidden = true;
    elModalBranchRow.hidden = true;
    elModalForceRow.hidden = true;

    elModalErr.hidden = true;
    elModalErr.textContent = '';
    elModalConfirm.disabled = false;
    elModalCancel.disabled = false;
    elModalClose.disabled = false;

    elModalBackdrop.hidden = false;
    elModalConfirm.focus();
  }

  function renderPluginUpdateModalContent() {
    if (
      typeof activeModalCtx === 'undefined' ||
      !activeModalCtx ||
      activeModalCtx.mode !== 'plugin_update'
    ) {
      return;
    }
    const st = pluginUpdateState;
    if (!st) return;
    const t = L();
    const targetChannel =
      activeModalCtx.channel === 'dev' || st.channel === 'dev' ? 'dev' : 'stable';

    elModalTitle.textContent = t.updateModalTitle;
    elModalClose.title = t.closeTip;
    elModalCancel.textContent = t.fCancel;

    const curVer = st.currentVersion ? `v${st.currentVersion}` : '';
    const tgtVer = st.targetVersion ? `v${st.targetVersion}` : '';
    elModalThread.textContent =
      curVer && tgtVer && curVer !== tgtVer
        ? `${st.displayName || 'APT'}: ${curVer} -> ${tgtVer}`
        : `${st.displayName || 'APT'} (${targetChannel})`;

    const pills = [];
    pills.push(
      `<span class="branch-pill">${ICONS.branch} <span>${esc(
        st.currentBranch || t.updateBranchDetached,
      )} -> ${esc(st.targetBranch || targetChannel)}</span></span>`,
    );
    if (st.behindCount > 0) {
      pills.push(`<span class="commit-pill">${esc(t.updateBehindCommits(st.behindCount))}</span>`);
    }
    if (st.targetShortSha) {
      pills.push(`<span class="wt-pill">${esc(st.targetShortSha)}</span>`);
    }
    elModalWtInfo.innerHTML = pills.join('');

    const releaseNotes = selectLocalizedReleaseNotes(st);
    const showingReleaseNotes = renderReleaseNotesSection(
      {
        box: 'pt-modal-release-notes',
        body: 'pt-modal-release-notes-body',
        label: 'pt-modal-release-notes-label',
        tag: 'pt-modal-release-notes-tag',
        pre: 'pt-modal-release-notes-pre',
        link: 'pt-modal-release-notes-link',
      },
      releaseNotes,
      t,
    );

    const modalCommitsEl =
      typeof document !== 'undefined' && typeof document.getElementById === 'function'
        ? document.getElementById('pt-modal-commits-list')
        : null;
    if (modalCommitsEl) {
      const showModalCommits =
        showingReleaseNotes &&
        Boolean(st.hasCommitsBeyondRelease) &&
        Array.isArray(st.recentCommits) &&
        st.recentCommits.length > 0;
      modalCommitsEl.hidden = !showModalCommits;
      modalCommitsEl.innerHTML = showModalCommits
        ? st.recentCommits.map((c) => `<li title="${esc(c)}">${esc(c)}</li>`).join('')
        : '';
    }

    const warnLines = [t.updateModalNote];
    if (!showingReleaseNotes && st.summary) warnLines.unshift(st.summary);
    elModalWarn.hidden = false;
    elModalWarn.textContent = warnLines.join(' ');

    if (typeof syncModalConfirmButton === 'function') {
      syncModalConfirmButton();
    }
  }

  // ---------- Dual-Install Guard & Legacy Migration Transition ----------
  let boardConflictCollapsed = false;
  let lastBoardConflictKey = '';
  let migrationDismissInFlight = false;

  function getInstallGuardSnapshot() {
    return (typeof lastServerInfoSnapshot !== 'undefined' && lastServerInfoSnapshot?.installGuard) || null;
  }

  function renderBoardConflictNotice() {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const pill = document.getElementById('btn-board-conflict-pill');
    const pillLabel = document.getElementById('lbl-board-conflict-pill');
    const banner = document.getElementById('board-conflict-banner');
    const titleEl = document.getElementById('board-conflict-title');
    const descEl = document.getElementById('board-conflict-desc');
    const inspectBtn = document.getElementById('btn-board-conflict-settings');
    const collapseBtn = document.getElementById('btn-board-conflict-collapse');
    const guard = getInstallGuardSnapshot();
    const t = L();

    const active = Boolean(
      supportsDualInstallGuard() && guard && guard.status === 'dual_install' && guard.hasConflict,
    );
    if (!active) {
      lastBoardConflictKey = '';
      boardConflictCollapsed = false;
      if (banner) {
        banner.hidden = true;
        banner.classList?.remove?.('is-critical', 'is-warning');
      }
      if (pill) {
        pill.hidden = true;
        pill.classList?.remove?.('is-critical', 'is-warning');
      }
      if (titleEl) titleEl.textContent = '';
      if (descEl) descEl.textContent = '';
      return;
    }

    const guardKey = String(
      guard.fingerprint || `${guard.status}:${guard.severity}:${(guard.conflicts || []).length}`,
    );
    if (guardKey !== lastBoardConflictKey) {
      lastBoardConflictKey = guardKey;
      boardConflictCollapsed = false;
    }

    const isWarning = guard.severity === 'warning';
    if (pillLabel) pillLabel.textContent = t.boardConflictPillLabel;
    if (pill) {
      pill.hidden = !boardConflictCollapsed;
      pill.classList?.toggle?.('is-warning', isWarning);
      pill.classList?.toggle?.('is-critical', !isWarning);
      pill.title = t.boardConflictPillTip;
      pill.setAttribute?.('aria-label', t.boardConflictPillTip);
      pill.setAttribute?.('aria-expanded', boardConflictCollapsed ? 'false' : 'true');
    }
    if (titleEl) titleEl.textContent = t.boardConflictBannerTitle(guard);
    if (descEl) descEl.textContent = t.boardConflictBannerDesc(guard);
    if (inspectBtn) inspectBtn.textContent = t.boardConflictInspectBtn;
    if (collapseBtn) {
      collapseBtn.title = t.boardConflictCollapseTip;
      collapseBtn.setAttribute?.('aria-label', t.boardConflictCollapseTip);
    }
    if (banner) {
      banner.hidden = boardConflictCollapsed;
      banner.classList?.toggle?.('is-warning', isWarning);
      banner.classList?.toggle?.('is-critical', !isWarning);
    }
  }

  function renderInstallGuardSettingsCard() {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const card = document.getElementById('settings-install-guard-card');
    if (!card) return;
    const guard = getInstallGuardSnapshot();
    const shouldShow = Boolean(
      supportsDualInstallGuard() &&
        guard &&
        (guard.status === 'dual_install' || guard.status === 'legacy_dir_inplace'),
    );
    if (!shouldShow) {
      card.hidden = true;
      card.classList?.remove?.('is-critical', 'is-warning', 'is-info');
      card.innerHTML = '';
      return;
    }

    const t = L();
    const toneClass =
      guard.status === 'legacy_dir_inplace'
        ? 'is-info'
        : guard.severity === 'warning'
          ? 'is-warning'
          : 'is-critical';
    const badgeText =
      guard.status === 'legacy_dir_inplace'
        ? t.installGuardBadgeInfo
        : guard.severity === 'warning'
          ? t.installGuardBadgeWarning
          : t.installGuardBadgeCritical;
    const descText =
      guard.status === 'legacy_dir_inplace' ? t.installGuardInplaceDesc : t.installGuardDualDesc;
    const installs = Array.isArray(guard.installs) ? guard.installs : [];

    const rowsHtml = installs
      .map((item) => {
        const enabledLabel =
          item.enabled === true
            ? t.installGuardTagEnabled
            : item.enabled === false
              ? t.installGuardTagDisabled
              : t.installGuardTagUnknown;
        const showCmd = Boolean(
          guard.status === 'dual_install' && !item.isCurrent && item.removeCommand,
        );
        const cmdBlock = showCmd
          ? `<div class="install-guard-cmd-row">` +
            `<code class="install-guard-cmd-code">${esc(item.removeCommand)}</code>` +
            `<button type="button" class="ghost btn-xs" data-copy-install-cmd="${esc(item.removeCommand)}">${esc(t.installGuardCopyCmdBtn)}</button>` +
            `</div>`
          : '';
        return (
          `<div class="install-guard-item">` +
          `<div class="install-guard-item-hdr">` +
          `<span class="install-guard-path">${esc(item.dirPath || item.dirName || '')}</span>` +
          `<span class="install-guard-tags">` +
          (item.isCurrent ? `<span class="install-guard-tag">${esc(t.installGuardTagCurrent)}</span>` : '') +
          (item.version ? `<span class="install-guard-tag">v${esc(item.version)}</span>` : '') +
          `<span class="install-guard-tag">${esc(enabledLabel)}</span>` +
          `</span>` +
          `</div>` +
          cmdBlock +
          `</div>`
        );
      })
      .join('');

    card.classList?.remove?.('is-critical', 'is-warning', 'is-info');
    card.classList?.add?.(toneClass);
    card.innerHTML =
      `<div class="install-guard-head">` +
      `<span class="install-guard-title">${esc(t.installGuardCardTitle(guard))}</span>` +
      `<span class="install-guard-badge ${toneClass}">${esc(badgeText)}</span>` +
      `</div>` +
      `<p class="install-guard-desc">${esc(descText)}</p>` +
      `<div class="install-guard-list">${rowsHtml}</div>`;
    card.hidden = false;
  }

  function renderMigrationTransitionBanner(snap) {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const banner = document.getElementById('migration-transition-banner');
    if (!banner) return;
    const notice = snap?.migrationNotice;
    if (!supportsMigrationTransitionNotice() || !notice || !notice.visible) {
      banner.hidden = true;
      return;
    }
    const t = L();
    const titleEl = document.getElementById('lbl-mig-title');
    const descEl = document.getElementById('lbl-mig-desc');
    const rebindBtn = document.getElementById('btn-mig-rebind');
    const dismissBtn = document.getElementById('btn-mig-dismiss');
    if (titleEl) titleEl.textContent = t.migrationNoticeTitle;
    if (descEl) descEl.textContent = t.migrationNoticeDesc;
    if (rebindBtn) rebindBtn.textContent = t.migrationSwitchBtn;
    if (dismissBtn) {
      dismissBtn.textContent = t.migrationDismissBtn;
      dismissBtn.disabled = migrationDismissInFlight;
    }
    banner.hidden = false;
  }

  async function dismissMigrationTransitionNotice(triggerBtn = null) {
    if (migrationDismissInFlight) return;
    const t = L();
    if (!supportsMigrationTransitionNotice()) {
      if (typeof flashToast === 'function') {
        flashToast(t.migrationDismissUnsupportedErr, 'err', 3600);
      }
      return;
    }
    if (!lastSnap || lastSnapScopeEpoch !== scopeEpoch || !lastSnap.scopeKey) {
      if (typeof flashToast === 'function') {
        flashToast(t.migrationDismissErr, 'err', 3000);
      }
      return;
    }
    const reqEpoch = scopeEpoch;
    migrationDismissInFlight = true;
    if (triggerBtn) triggerBtn.disabled = true;
    try {
      const dismissScopeKey = String(lastSnap.scopeKey || '').trim();
      const dismissCoordId = String(lastSnap.coordinator?.conversationId || '').trim();
      const liveHostId = typeof getHostConvId === 'function' ? getHostConvId() : '';
      const hasBoardAnchor = Boolean(
        (typeof workspace !== 'undefined' ? String(workspace || '').trim() : '') ||
          dismissScopeKey ||
          dismissCoordId,
      );
      const payload = buildScopePayload(
        {
          scopeKey: dismissScopeKey,
          coordinatorId: dismissCoordId,
          ...(hasBoardAnchor && liveHostId && liveHostId !== dismissCoordId
            ? { conversationId: '' }
            : {}),
        },
        { stripUnmatchedHostConv: true },
      );
      const res = await postApi(
        '/api/migration_notice_dismiss',
        '/api/migration_notice_dismiss_get',
        payload,
        { timeoutMs: 0, allowGetFallback: false },
      );
      if (!res || res.ok === false || res.action !== 'migration_notice_dismiss') {
        throw new Error(res?.error || t.migrationDismissErr);
      }
      if (reqEpoch === scopeEpoch && lastSnap) {
        lastSnap = {
          ...lastSnap,
          migrationNotice: res.migrationNotice || { visible: false, dismissed: true },
        };
        lastBoardKey = '';
        renderBoard(lastSnap);
      }
    } catch (err) {
      if (err?.isBackendMismatch && typeof markStaleBackendMismatch === 'function') {
        markStaleBackendMismatch(err.code || 'route_not_found');
      }
      if (typeof flashToast === 'function') {
        flashToast(err?.message || t.migrationDismissErr, 'err', 3600);
      }
    } finally {
      migrationDismissInFlight = false;
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  const elBtnConflictPillInit =
    typeof document !== 'undefined' ? document.getElementById('btn-board-conflict-pill') : null;
  if (elBtnConflictPillInit) {
    elBtnConflictPillInit.addEventListener('click', () => {
      boardConflictCollapsed = false;
      renderBoardConflictNotice();
    });
  }
  const elBtnConflictCollapseInit =
    typeof document !== 'undefined' ? document.getElementById('btn-board-conflict-collapse') : null;
  if (elBtnConflictCollapseInit) {
    elBtnConflictCollapseInit.addEventListener('click', () => {
      boardConflictCollapsed = true;
      renderBoardConflictNotice();
    });
  }
  const elBtnConflictInspectInit =
    typeof document !== 'undefined' ? document.getElementById('btn-board-conflict-settings') : null;
  if (elBtnConflictInspectInit) {
    elBtnConflictInspectInit.addEventListener('click', () => {
      if (typeof openSettingsScreen === 'function') openSettingsScreen();
      document.getElementById('settings-install-guard-card')?.scrollIntoView?.({
        block: 'start',
        behavior: 'smooth',
      });
    });
  }
  const elInstallGuardCardInit =
    typeof document !== 'undefined' ? document.getElementById('settings-install-guard-card') : null;
  if (elInstallGuardCardInit) {
    elInstallGuardCardInit.addEventListener('click', (ev) => {
      const copyBtn = ev.target?.closest?.('[data-copy-install-cmd]');
      if (!copyBtn) return;
      const cmd = copyBtn.getAttribute('data-copy-install-cmd') || '';
      if (cmd && typeof copyText === 'function') {
        copyText(cmd, L().installGuardCopiedToast);
      }
    });
  }
  const elBtnMigRebindInit =
    typeof document !== 'undefined' ? document.getElementById('btn-mig-rebind') : null;
  if (elBtnMigRebindInit) {
    elBtnMigRebindInit.addEventListener('click', (ev) => {
      if (typeof openRebindCoordinatorModal === 'function') {
        openRebindCoordinatorModal(ev.currentTarget);
      }
    });
  }
  const elBtnMigDismissInit =
    typeof document !== 'undefined' ? document.getElementById('btn-mig-dismiss') : null;
  if (elBtnMigDismissInit) {
    elBtnMigDismissInit.addEventListener('click', (ev) => {
      dismissMigrationTransitionNotice(ev.currentTarget);
    });
  }

  if (elBtnChannelStable) {
    elBtnChannelStable.addEventListener('click', () => {
      if (backendVersionMismatch && !pluginUpdateState) return;
      if (pluginUpdateState?.channel === 'stable' && pluginUpdateState?.checkedAt) return;
      runManualUpdateCheck('stable');
    });
  }
  if (elBtnChannelDev) {
    elBtnChannelDev.addEventListener('click', () => {
      if (backendVersionMismatch && !pluginUpdateState) return;
      if (pluginUpdateState?.channel === 'dev' && pluginUpdateState?.checkedAt) return;
      runManualUpdateCheck('dev');
    });
  }
  if (elBtnUpdateCheck) {
    elBtnUpdateCheck.addEventListener('click', () => {
      runManualUpdateCheck(pluginUpdateState?.channel || '');
    });
  }
  if (elBtnUpdateApply) {
    elBtnUpdateApply.addEventListener('click', (ev) => {
      openPluginUpdateModal(ev.currentTarget);
    });
  }
  const boardDriftDomInit = getBoardDriftDom();
  if (boardDriftDomInit.pill) {
    boardDriftDomInit.pill.addEventListener('click', () => {
      setBoardDriftCollapsed(false);
    });
  }
  if (boardDriftDomInit.collapseBtn) {
    boardDriftDomInit.collapseBtn.addEventListener('click', () => {
      setBoardDriftCollapsed(true);
    });
  }
  if (boardDriftDomInit.detailsBtn) {
    boardDriftDomInit.detailsBtn.addEventListener('click', () => {
      if (typeof openSettingsScreen === 'function') openSettingsScreen();
      elUpdateCard?.scrollIntoView?.({ block: 'end', behavior: 'smooth' });
    });
  }

  function refreshLiveThreadDurations(nowMs = Date.now()) {
    if (typeof threadsSectionCollapsed !== 'undefined' && threadsSectionCollapsed) return;
    if (!lastSnap || !Array.isArray(lastSnap.threads) || !lastSnap.threads.length) return;
    if (typeof document === 'undefined' || document.hidden) return;
    if (typeof document.getElementById !== 'function') return;
    const cardsEl = document.getElementById('threads-cards');
    if (!cardsEl || typeof cardsEl.querySelectorAll !== 'function') return;
    const hasRunningThread = lastSnap.threads.some(
      (th) =>
        th &&
        !th.archived &&
        (th.bucket === 'working' ||
          th.runState === 'RUN_STATE_RUNNING' ||
          Boolean(th.hasPendingBgTask)),
    );
    if (!hasRunningThread) {
      const hasStaleRunningDom =
        typeof cardsEl.querySelector === 'function'
          ? Boolean(cardsEl.querySelector('.o2-usage-duration.is-running'))
          : cardsEl.querySelectorAll('.o2-usage-duration.is-running').length > 0;
      if (!hasStaleRunningDom) return;
    }
    const t = L();
    const byId = new Map(lastSnap.threads.map((x) => [x.threadId, x]));
    cardsEl.querySelectorAll('.o2-usage-duration[data-duration-thread]').forEach((el) => {
      const tid = el.getAttribute('data-duration-thread') || '';
      const th = byId.get(tid);
      if (!th || th.archived) return;
      const info = buildThreadDurationTelemetry(th, nowMs, t);
      if (!info) return;
      if (el.classList && typeof el.classList.toggle === 'function') {
        el.classList.toggle('is-running', info.isRunning);
      }
      if (el.title !== info.tip) el.title = info.tip;
      const valEl = typeof el.querySelector === 'function' ? el.querySelector('.o2-usage-val') : null;
      if (valEl && valEl.textContent !== info.text) {
        valEl.textContent = info.text;
      }
    });
  }

  function hasActiveRunningThreads(snap = typeof lastSnap !== 'undefined' ? lastSnap : null) {
    const list = snap && Array.isArray(snap.threads) ? snap.threads : null;
    if (!list || !list.length) return false;
    return list.some(
      (th) =>
        th &&
        !th.archived &&
        (th.bucket === 'working' ||
          th.runState === 'RUN_STATE_RUNNING' ||
          Boolean(th.hasPendingBgTask)),
    );
  }

  function shouldRunLiveDurationTimer(snap = typeof lastSnap !== 'undefined' ? lastSnap : null) {
    if (typeof document === 'undefined' || document.hidden) return false;
    if (typeof settingsScreenOpen !== 'undefined' && settingsScreenOpen) return false;
    if (typeof openThreadId !== 'undefined' && openThreadId) return false;
    if (typeof openExternalCodexSessionId !== 'undefined' && openExternalCodexSessionId) return false;
    if (typeof currentTab !== 'undefined' && currentTab !== 'threads') return false;
    if (typeof elBoardScreen !== 'undefined' && (!elBoardScreen || elBoardScreen.hidden)) return false;
    if (typeof threadsSectionCollapsed !== 'undefined' && threadsSectionCollapsed) return false;
    return hasActiveRunningThreads(snap);
  }

  function syncLiveDurationTimer(snap = typeof lastSnap !== 'undefined' ? lastSnap : null) {
    const wantRun = shouldRunLiveDurationTimer(snap);
    if (!wantRun) {
      if (typeof liveDurationTimer !== 'undefined' && liveDurationTimer !== null) {
        clearInterval(liveDurationTimer);
        liveDurationTimer = null;
      }
      return false;
    }
    if (typeof liveDurationTimer !== 'undefined' && liveDurationTimer !== null) {
      return true;
    }
    const tickMs = typeof LIVE_DURATION_TICK_MS === 'number' ? LIVE_DURATION_TICK_MS : 1000;
    liveDurationTimer = setInterval(() => {
      if (!shouldRunLiveDurationTimer()) {
        syncLiveDurationTimer();
        return;
      }
      refreshLiveThreadDurations();
      if (!hasActiveRunningThreads()) {
        syncLiveDurationTimer();
      }
    }, tickMs);
    return true;
  }

  // ---------- Boot & Reactive Polling ----------
  async function readInitialWorkspaceUrisWithTimeout(
    sidecarApi = typeof window !== 'undefined' ? window.sidecar : null,
    timeoutMs = WORKSPACE_URIS_TIMEOUT_MS,
    lateOptions = null,
  ) {
    if (!sidecarApi || typeof sidecarApi.getWorkspaceUris !== 'function') {
      return [];
    }
    const ms = Math.max(50, Number(timeoutMs) || WORKSPACE_URIS_TIMEOUT_MS);
    const shouldIgnoreLate =
      typeof lateOptions === 'function'
        ? null
        : typeof lateOptions?.shouldIgnoreLate === 'function'
          ? lateOptions.shouldIgnoreLate
          : null;
    const onLateResolve =
      typeof lateOptions === 'function'
        ? lateOptions
        : typeof lateOptions?.onLateResolve === 'function'
          ? lateOptions.onLateResolve
          : null;
    let timer = null;
    let settled = false;
    let timedOut = false;
    try {
      const urisPromise = Promise.resolve(sidecarApi.getWorkspaceUris());
      urisPromise
        .then((lateUris) => {
          if (!timedOut || settled) return;
          if (shouldIgnoreLate && shouldIgnoreLate()) return;
          const normalizedLate = Array.isArray(lateUris) ? lateUris : [];
          if (typeof onLateResolve === 'function') {
            onLateResolve(normalizedLate);
            return;
          }
          const lateWs = String(normalizedLate[0] || '').trim();
          if (
            lateWs &&
            (typeof workspace === 'undefined' || !String(workspace || '').trim()) &&
            typeof resetScopeOnWorkspaceChange === 'function' &&
            resetScopeOnWorkspaceChange(lateWs)
          ) {
            if (
              typeof currentTab !== 'undefined' &&
              currentTab === 'library' &&
              typeof loadMemory === 'function'
            ) {
              loadMemory();
            }
            if (typeof refreshBoard === 'function') {
              refreshBoard(true);
            }
          }
        })
        .catch(() => {});
      const uris = await Promise.race([
        urisPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error('workspace_uris_timeout'));
          }, ms);
        }),
      ]);
      settled = true;
      return Array.isArray(uris) ? uris : [];
    } catch {
      return [];
    } finally {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
  }

  async function start() {
    applyLocale('en');
    await syncHostConversationScope();
    const fallbackParamWs = String(params.get('workspace') || '').trim();
    let hostWorkspaceEventSeen = false;
    if (window.sidecar && window.sidecar.getWorkspaceUris) {
      try {
        if (typeof window.sidecar.onWorkspaceChange === 'function') {
          window.sidecar.onWorkspaceChange((next) => {
            hostWorkspaceEventSeen = true;
            const nextWs = (next && next[0]) || '';
            if (resetScopeOnWorkspaceChange(nextWs)) {
              if (currentTab === 'library') loadMemory();
              refreshBoard(true);
            }
          });
        }
        const uris = await readInitialWorkspaceUrisWithTimeout(
          window.sidecar,
          WORKSPACE_URIS_TIMEOUT_MS,
          { shouldIgnoreLate: () => hostWorkspaceEventSeen },
        );
        if (!hostWorkspaceEventSeen) {
          workspace = (Array.isArray(uris) && uris[0]) || fallbackParamWs || '';
        }
      } catch {
        if (!hostWorkspaceEventSeen && !workspace && fallbackParamWs) {
          workspace = fallbackParamWs;
        }
      }
    } else if (!workspace && fallbackParamWs) {
      workspace = fallbackParamWs;
    }
    if (window.sidecar && typeof window.sidecar.onConversationChange === 'function') {
      try {
        window.sidecar.onConversationChange((next) => {
          const rawNext =
            typeof next === 'string'
              ? next
              : next?.conversationId || next?.id || '';
          const nextId =
            normalizeValidConversationId(rawNext) ||
            (rawNext && String(rawNext).trim() ? '' : readRawSidecarConvId());
          resetScopeOnConversationChange(nextId);
          if (currentTab === 'library') loadMemory();
          refreshBoard(true);
        });
      } catch {
        // Ignore optional listener errors
      }
    }
    syncDispatchModelSelectForState({ onlyIfChanged: true });
    loadSelectableModels(false);
    loadPluginUpdateStatus({ bg: true });
    await refreshBoard(true);
    setInterval(() => {
      refreshBoard(false);
    }, BOARD_POLL_MS);
    setInterval(() => {
      if (openThreadId) refreshOpenThread(false, false);
    }, CHAT_POLL_MS);
    syncLiveDurationTimer(lastSnap);
  }

  start();
})();
