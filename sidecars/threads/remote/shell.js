/**
 * APT Remote App Shell Script (/ _r / shell.js).
 * Zero inline scripts; communicates with Zero-Fork root iframe strictly via same-origin postMessage.
 */
(function initAptRemoteShell() {
  'use strict';

  const els = {
    hostName: document.getElementById('shell-host-name'),
    lsPill: document.getElementById('shell-ls-pill'),
    lsText: document.getElementById('shell-ls-text'),
    readonlyBadge: document.getElementById('shell-readonly-badge'),
    projectSelect: document.getElementById('shell-project-select'),
    themeBtn: document.getElementById('shell-theme-btn'),
    logoutBtn: document.getElementById('shell-logout-btn'),
    unauthGate: document.getElementById('shell-unauth-gate'),
    retryAuthBtn: document.getElementById('shell-retry-auth-btn'),
    workspaceMain: document.getElementById('shell-workspace-main'),
    chatPane: document.getElementById('shell-chat-pane'),
    panelPane: document.getElementById('shell-panel-pane'),
    panelFrame: document.getElementById('apt-panel-frame'),
    chatCoordState: document.getElementById('chat-coord-state'),
    chatRefreshBtn: document.getElementById('chat-refresh-btn'),
    bannerLsOffline: document.getElementById('chat-banner-ls-offline'),
    bannerWaiting: document.getElementById('chat-banner-waiting'),
    emergencyCancelBtn: document.getElementById('chat-emergency-cancel-btn'),
    chatMessages: document.getElementById('chat-messages'),
    chatInput: document.getElementById('chat-input'),
    chatSendForm: document.getElementById('chat-send-form'),
    chatSendBtn: document.getElementById('chat-send-btn'),
    chatCancelBtn: document.getElementById('chat-cancel-btn'),
    chatFeedback: document.getElementById('chat-send-feedback'),
    mobileTabs: document.getElementById('shell-mobile-tabs'),
    mobileTabChat: document.getElementById('mobile-tab-chat'),
    mobileTabPanel: document.getElementById('mobile-tab-panel'),
    modalBackdrop: document.getElementById('shell-modal-backdrop'),
    modalTitle: document.getElementById('shell-modal-title'),
    modalDesc: document.getElementById('shell-modal-desc'),
    modalError: document.getElementById('shell-modal-error'),
    modalCancel: document.getElementById('shell-modal-cancel'),
    modalConfirm: document.getElementById('shell-modal-confirm'),
  };

  // Private closure state — CSRF token never lives on window.
  let csrfToken = '';
  let authenticated = false;
  let sessionRole = 'readonly';
  let projects = [];
  let activeCoordinatorId = '';
  let activeWorkspacePath = '';
  let activeMessagesStamp = '';
  let loadMessagesSeq = 0;
  let lsOnline = true;
  let waitingForUserLocked = false;
  let coordRunning = false;
  let iframeBooted = false;
  let mobileActiveTab = 'chat'; // 'chat' | 'panel'
  let pollTimer = null;
  let isComposing = false;
  let sendingMessage = false;
  let pendingBusyPayload = null;
  let activeClientRequestId = '';
  let modalMode = 'none'; // 'none' | 'busy_send' | 'logout_confirm'

  function generateClientRequestId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return `req-${window.crypto.randomUUID()}`;
    }
    return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function loadStoredTheme() {
    try {
      const saved = String(window.localStorage.getItem('apt_remote_shell_theme') || '').toLowerCase();
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {
      // ignore storage failure
    }
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }

  let currentTheme = loadStoredTheme();

  function buildThemePayload(mode) {
    const dark = mode !== 'light';
    return {
      mode: dark ? 'dark' : 'light',
      scheme: dark ? 'dark' : 'light',
      isDark: dark,
      background: dark ? '#131416' : '#f8f9fb',
      foreground: dark ? '#eceff4' : '#111827',
      card: dark ? '#1b1d21' : '#ffffff',
      cardForeground: dark ? '#eceff4' : '#111827',
      muted: dark ? '#22252a' : '#f1f3f7',
      mutedForeground: dark ? '#9aa0a6' : '#4b5563',
      border: dark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(17, 24, 39, 0.12)',
      accent: dark ? '#8ab4f8' : '#2563eb',
      accentForeground: dark ? '#0b1220' : '#ffffff',
    };
  }

  function applyShellTheme(mode) {
    currentTheme = mode === 'light' ? 'light' : 'dark';
    const root = document.documentElement;
    root.classList.toggle('dark', currentTheme === 'dark');
    root.dataset.theme = currentTheme;
    try {
      window.localStorage.setItem('apt_remote_shell_theme', currentTheme);
    } catch {
      // ignore
    }
    postToPanelFrame({
      type: 'theme-change',
      theme: buildThemePayload(currentTheme),
    });
  }

  function postToPanelFrame(payload) {
    try {
      if (els.panelFrame && els.panelFrame.contentWindow && iframeBooted) {
        els.panelFrame.contentWindow.postMessage(payload, window.location.origin);
      }
    } catch {
      // ignore detached iframe errors
    }
  }

  async function apiFetch(url, options) {
    const opts = options ? Object.assign({}, options) : {};
    const method = String(opts.method || 'GET').toUpperCase();
    const headers = Object.assign({ 'X-APT-Remote-Client': 'web' }, opts.headers || {});
    if (method !== 'GET' && method !== 'HEAD' && csrfToken) {
      headers['X-APT-Remote-CSRF'] = csrfToken;
    }
    const res = await fetch(url, {
      method,
      headers,
      body: opts.body,
      credentials: 'same-origin',
    });
    if (res.status === 401) {
      setAuthenticatedState(false);
    }
    return res;
  }

  function isMobileLayout() {
    return window.innerWidth < 960;
  }

  function isChatPaneHidden() {
    return Boolean(document.hidden || (isMobileLayout() && mobileActiveTab !== 'chat'));
  }

  function syncViewportLayout() {
    const mobile = isMobileLayout();
    if (els.mobileTabs) {
      els.mobileTabs.hidden = !authenticated || !mobile;
    }
    if (els.chatPane && els.panelPane) {
      if (!mobile) {
        els.chatPane.classList.remove('is-mobile-hidden');
        els.panelPane.classList.remove('is-mobile-hidden');
      } else {
        const showChat = mobileActiveTab === 'chat';
        els.chatPane.classList.toggle('is-mobile-hidden', !showChat);
        // Setting display: none triggers app.js isPanelHidden() to pause iframe polling/animations.
        els.panelPane.classList.toggle('is-mobile-hidden', showChat);
      }
    }
    if (els.mobileTabChat) {
      els.mobileTabChat.classList.toggle('is-active', mobileActiveTab === 'chat');
      els.mobileTabChat.setAttribute('aria-pressed', String(mobileActiveTab === 'chat'));
    }
    if (els.mobileTabPanel) {
      els.mobileTabPanel.classList.toggle('is-active', mobileActiveTab === 'panel');
      els.mobileTabPanel.setAttribute('aria-pressed', String(mobileActiveTab === 'panel'));
    }
    if (authenticated) {
      if (isChatPaneHidden()) {
        stopPolling();
      } else if (!pollTimer) {
        startPolling();
      }
    }
  }

  function syncVisualViewportHeight() {
    const vv = window.visualViewport;
    const height = vv && vv.height ? Math.round(vv.height) : window.innerHeight;
    document.documentElement.style.setProperty('--shell-vv-height', `${height}px`);
  }

  function setAuthenticatedState(ok, sessionData) {
    authenticated = Boolean(ok);
    if (!authenticated) {
      csrfToken = '';
      loadMessagesSeq += 1;
      activeMessagesStamp = '';
      stopPolling();
      if (els.unauthGate) els.unauthGate.hidden = false;
      if (els.workspaceMain) els.workspaceMain.hidden = true;
      if (els.panelFrame && els.panelFrame.getAttribute('src')) {
        els.panelFrame.removeAttribute('src');
      }
      iframeBooted = false;
      syncViewportLayout();
      return;
    }

    csrfToken = String((sessionData && sessionData.csrfToken) || '');
    sessionRole = String((sessionData && sessionData.role) || 'readonly');
    const hostName = String((sessionData && sessionData.hostName) || 'APT Host').trim() || 'APT Host';
    if (els.hostName) els.hostName.textContent = hostName;
    if (els.readonlyBadge) els.readonlyBadge.hidden = sessionRole !== 'readonly';
    if (els.unauthGate) els.unauthGate.hidden = true;
    if (els.workspaceMain) els.workspaceMain.hidden = false;
    syncComposerAbility();
    syncViewportLayout();
  }

  function setSendFeedback(text, tone) {
    if (!els.chatFeedback) return;
    const msg = String(text || '').trim();
    els.chatFeedback.textContent = msg;
    els.chatFeedback.dataset.tone = tone || 'info';
    els.chatFeedback.hidden = !msg;
  }

  function syncComposerAbility() {
    const readonly = sessionRole === 'readonly';
    const disabled = readonly || !lsOnline || waitingForUserLocked;
    if (els.bannerLsOffline) els.bannerLsOffline.hidden = lsOnline;
    if (els.bannerWaiting) els.bannerWaiting.hidden = !waitingForUserLocked;
    if (els.chatInput) {
      els.chatInput.disabled = disabled || sendingMessage;
      if (readonly) {
        els.chatInput.placeholder = '当前设备为只读权限（readonly），仅可查看对话与面板状态。';
      } else if (!lsOnline) {
        els.chatInput.placeholder = '宿主机 Antigravity Language Server 离线，暂不可发送消息。';
      } else if (waitingForUserLocked) {
        els.chatInput.placeholder = '总控等待宿主机桌面确认（WAITING_FOR_USER），发送已锁定。';
      } else {
        els.chatInput.placeholder = '向总控发送指令或问题（Enter 发送，Shift+Enter 换行）';
      }
    }
    if (els.chatSendBtn) {
      els.chatSendBtn.disabled = disabled || sendingMessage;
    }
    if (els.chatCancelBtn) {
      els.chatCancelBtn.hidden = readonly || !lsOnline || (!coordRunning && !waitingForUserLocked);
    }
  }

  function renderLsStatus(online) {
    lsOnline = Boolean(online);
    if (els.lsPill) {
      els.lsPill.classList.toggle('is-online', lsOnline);
      els.lsPill.classList.toggle('is-offline', !lsOnline);
    }
    if (els.lsText) {
      els.lsText.textContent = lsOnline ? 'LS 在线' : 'LS 离线';
    }
    syncComposerAbility();
  }

  function renderProjectSelector() {
    if (!els.projectSelect) return;
    els.projectSelect.innerHTML = '';
    if (!projects.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '暂无已绑定总控项目';
      els.projectSelect.appendChild(opt);
      return;
    }
    for (const proj of projects) {
      const opt = document.createElement('option');
      opt.value = proj.coordinatorId;
      opt.textContent = proj.projectName || proj.title || proj.workspacePath || proj.coordinatorId;
      if (proj.coordinatorId === activeCoordinatorId) {
        opt.selected = true;
      }
      els.projectSelect.appendChild(opt);
    }
  }

  function syncIframeProject(forceReload) {
    if (!authenticated || !els.panelFrame || !activeCoordinatorId) return;
    if (!iframeBooted || forceReload) {
      const params = new URLSearchParams();
      if (activeWorkspacePath) params.set('workspace', activeWorkspacePath);
      params.set('conversationId', activeCoordinatorId);
      els.panelFrame.setAttribute('src', `/?${params.toString()}`);
      iframeBooted = true;
      return;
    }
    postToPanelFrame({
      type: 'apt-remote:set-workspace',
      workspace: activeWorkspacePath,
      workspaceUris: activeWorkspacePath ? [activeWorkspacePath] : [],
    });
    postToPanelFrame({
      type: 'apt-remote:set-conversation',
      conversationId: activeCoordinatorId,
    });
  }

  function selectProjectByCoordinatorId(coordId, notifyFrame, options) {
    const skipAutoMessages = Boolean(options && options.skipAutoMessages);
    const target = projects.find((p) => p.coordinatorId === coordId) || projects[0] || null;
    if (!target) {
      activeCoordinatorId = '';
      activeWorkspacePath = '';
      loadMessagesSeq += 1;
      activeMessagesStamp = '';
      renderProjectSelector();
      return;
    }
    const changed = activeCoordinatorId !== target.coordinatorId;
    activeCoordinatorId = target.coordinatorId;
    activeWorkspacePath = target.workspacePath || target.repoRoot || '';
    if (changed) {
      loadMessagesSeq += 1;
      activeMessagesStamp = '';
    }
    renderProjectSelector();
    if (!iframeBooted || (notifyFrame && changed)) {
      syncIframeProject(false);
    }
    if (changed) {
      activeClientRequestId = '';
      setSendFeedback('', 'info');
      if (!skipAutoMessages) {
        void loadCoordinatorMessages();
      }
    }
  }

  async function loadHealth() {
    try {
      const res = await apiFetch('/_r/api/v1/health');
      const data = await res.json().catch(() => null);
      if (res.ok && data) {
        renderLsStatus(Boolean(data.lsOnline));
      }
    } catch {
      renderLsStatus(false);
    }
  }

  async function loadProjects(options) {
    const skipAutoMessages = Boolean(options && options.skipAutoMessages);
    try {
      const qs = activeCoordinatorId ? `?activeCoordinatorId=${encodeURIComponent(activeCoordinatorId)}` : '';
      const res = await apiFetch(`/_r/api/v1/projects${qs}`);
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (!data || !Array.isArray(data.projects)) return;
      projects = data.projects;
      if (typeof data.lsOnline === 'boolean') {
        renderLsStatus(data.lsOnline);
      }
      selectProjectByCoordinatorId(
        activeCoordinatorId || (projects[0] && projects[0].coordinatorId) || '',
        false,
        { skipAutoMessages },
      );
    } catch {
      // ignore transient poll error
    }
  }

  function formatTurnTime(raw) {
    if (!raw) return '';
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function extractTraceSummaryText(item) {
    const entries = Array.isArray(item.entries)
      ? item.entries
      : Array.isArray(item.calls)
        ? item.calls
        : Array.isArray(item.events)
          ? item.events
          : [];
    const focus = String(item.lastFocus || item.activeHeader || '').trim();
    const parts = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || typeof entry !== 'object') continue;
      if (String(entry.kind || '').toLowerCase() === 'thought') continue;
      const label = String(entry.label || entry.name || '').trim();
      const target = String(entry.shortFile || entry.target || '').trim();
      const desc = label && target && target !== label ? `${label} ${target}` : label || target || String(entry.text || '').trim();
      if (desc && parts.indexOf(desc) < 0) {
        parts.push(desc);
        if (parts.length >= 3) break;
      }
    }
    if (parts.length > 0) {
      const prefix = focus ? `${focus}: ` : '';
      return `${prefix}${parts.join('、')} (${entries.length}步)`;
    }
    if (focus) {
      return entries.length > 0 ? `${focus} (${entries.length}步)` : focus;
    }
    const thinking = String(item.thinking || '').trim();
    if (thinking) {
      return entries.length > 0 ? `思考与工具 (${entries.length}步): ${thinking.slice(0, 120)}` : thinking.slice(0, 160);
    }
    if (entries.length > 0) {
      return `工具轨迹 (${entries.length}步)`;
    }
    return '';
  }

  function extractStepsCardSummaryText(item) {
    const steps = Array.isArray(item.steps) ? item.steps : [];
    if (!steps.length) return '';
    let doneCount = 0;
    let focusTitle = '';
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (!s || typeof s !== 'object') continue;
      if (s.status === 'done') doneCount += 1;
      if (!focusTitle && s.status === 'in_progress' && s.title) {
        focusTitle = String(s.title).trim();
      }
    }
    if (!focusTitle) {
      const last = steps[steps.length - 1];
      focusTitle = String((last && last.title) || '').trim();
    }
    return focusTitle
      ? `执行步骤 (${doneCount}/${steps.length}): ${focusTitle}`
      : `执行步骤 (${doneCount}/${steps.length})`;
  }

  function extractQuoteFallbackText(item) {
    const qList = [];
    if (Array.isArray(item.quotes)) {
      for (const q of item.quotes) {
        const qt = String((q && q.text) || '').trim();
        if (qt) qList.push(qt);
      }
    }
    if (qList.length === 0 && Array.isArray(item.segments)) {
      for (const seg of item.segments) {
        if (seg && seg.type === 'quote' && seg.text) {
          qList.push(String(seg.text).trim());
        }
      }
    }
    return qList.length > 0 ? `[引用] ${qList.join(' | ')}` : '';
  }

  function formatMessageBodyText(item, rawKind, isUser, attNames) {
    const rawText = String(
      item.text || item.content || item.summary || item.output || item.taskText || item.activeHeader || '',
    ).trim();
    if (rawText) return rawText;
    if (rawKind === 'trace') {
      const traceSummary = extractTraceSummaryText(item);
      if (traceSummary) return traceSummary;
    }
    if (rawKind === 'steps_card') {
      const stepsSummary = extractStepsCardSummaryText(item);
      if (stepsSummary) return stepsSummary;
    }
    if (isUser) {
      const quoteFallback = extractQuoteFallbackText(item);
      if (quoteFallback) {
        return attNames.length ? `${quoteFallback} [附件] ${attNames.join(', ')}` : quoteFallback;
      }
    }
    if (attNames.length > 0) {
      return `[附件] ${attNames.join(', ')}`;
    }
    return '(空消息)';
  }

  function renderMessages(items) {
    if (!els.chatMessages) return;
    const prevScrollBottom =
      els.chatMessages.scrollHeight - els.chatMessages.scrollTop - els.chatMessages.clientHeight < 48;
    els.chatMessages.innerHTML = '';

    const list = Array.isArray(items) ? items : [];
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'pt-chat-empty';
      empty.textContent = activeCoordinatorId ? '当前总控尚无对话记录。' : '请先在宿主机初始化总控项目。';
      els.chatMessages.appendChild(empty);
      return;
    }

    for (const item of list) {
      const card = document.createElement('article');
      const rawKind = String(item.kind || item.role || item.type || 'assistant').toLowerCase();
      const isUser = rawKind === 'user';
      const isTool =
        rawKind === 'tool' ||
        rawKind === 'trace' ||
        rawKind === 'task_result' ||
        rawKind === 'steps_card' ||
        rawKind === 'thought' ||
        rawKind === 'note' ||
        rawKind === 'subagent' ||
        rawKind === 'subagent_reply' ||
        rawKind === 'task_brief' ||
        rawKind === 'assignment' ||
        rawKind === 'checkpoint' ||
        rawKind === 'timer';
      const roleClass = isUser ? 'user' : isTool ? 'tool' : 'assistant';
      card.className = `pt-msg-item is-${roleClass}`;

      const meta = document.createElement('div');
      meta.className = 'pt-msg-meta';
      const roleSpan = document.createElement('span');
      roleSpan.className = 'pt-msg-role';
      roleSpan.textContent = isUser
        ? '用户'
        : rawKind === 'steps_card'
          ? '执行步骤'
          : isTool
            ? item.toolName || item.title || item.activeHeader || item.lastFocus || '工具调用'
            : '总控';
      meta.appendChild(roleSpan);

      const ts = formatTurnTime(item.createdAt || item.created_at);
      if (ts) {
        const timeSpan = document.createElement('span');
        timeSpan.className = 'pt-msg-time';
        timeSpan.textContent = ts;
        meta.appendChild(timeSpan);
      }

      const body = document.createElement('div');
      body.className = 'pt-msg-body';
      const attNames = Array.isArray(item.attachments)
        ? item.attachments.map((a) => String((a && (a.name || a.path)) || '').trim()).filter(Boolean)
        : [];
      body.textContent = formatMessageBodyText(item, rawKind, isUser, attNames);

      card.appendChild(meta);
      card.appendChild(body);
      els.chatMessages.appendChild(card);
    }

    if (prevScrollBottom) {
      els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
    }
  }

  async function loadCoordinatorMessages(options) {
    if (!authenticated || !activeCoordinatorId) return;
    const forceFull = Boolean(options && options.forceFull);
    if (forceFull) {
      activeMessagesStamp = '';
    }
    const reqCoordId = activeCoordinatorId;
    const reqSeq = ++loadMessagesSeq;
    try {
      let url = `/_r/api/v1/coordinator/messages?coordinatorId=${encodeURIComponent(reqCoordId)}&limit=80&compact=1`;
      if (activeMessagesStamp) {
        url += `&sinceStamp=${encodeURIComponent(activeMessagesStamp)}`;
      }
      const res = await apiFetch(url);
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (!data || !authenticated || activeCoordinatorId !== reqCoordId || reqSeq !== loadMessagesSeq) {
        return;
      }
      if (typeof data.lsOnline === 'boolean') {
        renderLsStatus(data.lsOnline);
      }
      const live = (data && data.liveState) || data || {};
      waitingForUserLocked = Boolean(data.waitingForUserLocked || live.waitingForUserLocked);
      coordRunning = Boolean(live.isRunning || String(live.runState || '').includes('RUNNING'));
      if (els.chatCoordState) {
        const fallbackLabel = waitingForUserLocked
          ? 'WAITING_FOR_USER'
          : (coordRunning ? 'RUNNING' : 'IDLE');
        const rawState = String(live.runState || fallbackLabel).replace(/^RUN_STATE_/, '');
        els.chatCoordState.textContent = rawState || fallbackLabel;
        els.chatCoordState.dataset.state = waitingForUserLocked ? 'waiting' : coordRunning ? 'running' : 'idle';
      }
      syncComposerAbility();
      if (typeof data.stamp === 'string' && data.stamp) {
        activeMessagesStamp = data.stamp;
      }
      if (data.unchanged === true) {
        return;
      }
      renderMessages(Array.isArray(data.messages) ? data.messages : data.items);
    } catch {
      // ignore transient error
    }
  }

  function setModalError(message) {
    if (!els.modalError) return;
    const msg = String(message || '').trim();
    els.modalError.textContent = msg;
    els.modalError.hidden = !msg;
  }

  function openModal(mode, config) {
    modalMode = mode;
    setModalError('');
    if (els.modalTitle) els.modalTitle.textContent = config.title;
    if (els.modalDesc) els.modalDesc.textContent = config.desc;
    if (els.modalConfirm) {
      els.modalConfirm.disabled = false;
      els.modalConfirm.textContent = config.confirmLabel;
    }
    if (els.modalCancel) {
      els.modalCancel.disabled = false;
      els.modalCancel.textContent = config.cancelLabel || '取消';
    }
    if (els.modalBackdrop) els.modalBackdrop.hidden = false;
  }

  function closeModal() {
    modalMode = 'none';
    setModalError('');
    if (els.modalConfirm) els.modalConfirm.disabled = false;
    if (els.modalCancel) els.modalCancel.disabled = false;
    if (els.modalBackdrop) els.modalBackdrop.hidden = true;
  }

  async function sendCoordinatorMessage(forceMode) {
    if (!activeCoordinatorId || sendingMessage) return;
    const text = pendingBusyPayload ? pendingBusyPayload.message : String(els.chatInput ? els.chatInput.value : '').trim();
    if (!text) return;
    if (!activeClientRequestId) {
      activeClientRequestId = generateClientRequestId();
    }
    const clientRequestId = activeClientRequestId;
    sendingMessage = true;
    syncComposerAbility();
    setSendFeedback('正在发送至总控…', 'info');

    try {
      const body = {
        coordinatorId: activeCoordinatorId,
        clientRequestId,
        message: text,
      };
      if (forceMode) body.forceMode = forceMode;
      const res = await apiFetch('/_r/api/v1/coordinator/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);

      if (res.status === 503 && data && data.code === 'LS_OFFLINE') {
        renderLsStatus(false);
        setSendFeedback('宿主机 Language Server 当前离线（503 LS_OFFLINE），未能发送。', 'error');
        return;
      }

      if (res.status === 409 && data && data.code === 'COORDINATOR_WAITING_FOR_USER') {
        waitingForUserLocked = true;
        syncComposerAbility();
        setSendFeedback('总控正在等待宿主机桌面确认，已锁定发送；可使用「紧急 Cancel」中止。', 'error');
        return;
      }

      if (res.status === 409 && data && data.code === 'COORDINATOR_BUSY') {
        pendingBusyPayload = { message: text, clientRequestId };
        openModal('busy_send', {
          title: '总控正在执行当前回合（409）',
          desc: '直接插入消息可能打乱工具状态。推荐使用「先停再发」取消当前调用后立即发送本条指令。',
          confirmLabel: '先停再发 (cancel_and_send)',
          cancelLabel: '保留等待',
        });
        setSendFeedback('总控运行中，请在弹窗选择操作。', 'warn');
        return;
      }

      if (!res.ok || !data || !data.sent) {
        setSendFeedback((data && data.error) || `发送失败（HTTP ${res.status}）`, 'error');
        return;
      }

      pendingBusyPayload = null;
      activeClientRequestId = '';
      if (els.chatInput) els.chatInput.value = '';
      setSendFeedback(data.verifiedViaTranscript ? '超时后已核验消息成功送达总控。' : '已送达总控。', 'ok');
      await loadCoordinatorMessages();
    } catch (err) {
      setSendFeedback(err && err.message ? `发送异常: ${err.message}` : '发送失败', 'error');
    } finally {
      sendingMessage = false;
      syncComposerAbility();
    }
  }

  async function cancelCoordinator() {
    if (!activeCoordinatorId) return;
    setSendFeedback('正在请求中止总控当前回合…', 'info');
    try {
      const res = await apiFetch('/_r/api/v1/coordinator/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ coordinatorId: activeCoordinatorId }),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 503) {
        renderLsStatus(false);
        setSendFeedback('宿主机 Language Server 离线，无法执行 Cancel。', 'error');
        return;
      }
      if (!res.ok || !data || !data.canceled) {
        setSendFeedback((data && data.error) || `Cancel 失败（HTTP ${res.status}）`, 'error');
        return;
      }
      waitingForUserLocked = false;
      coordRunning = false;
      setSendFeedback('已发送 Cancel 指令。', 'ok');
      await loadCoordinatorMessages();
    } catch (err) {
      setSendFeedback(err && err.message ? `Cancel 异常: ${err.message}` : 'Cancel 失败', 'error');
    }
  }

  async function performLogout() {
    setModalError('');
    if (els.logoutBtn) els.logoutBtn.disabled = true;
    if (els.modalConfirm) els.modalConfirm.disabled = true;
    if (els.modalCancel) els.modalCancel.disabled = true;
    const showLogoutFailure = (errMsg) => {
      setSendFeedback(errMsg, 'error');
      const modalOpen = Boolean(els.modalBackdrop && !els.modalBackdrop.hidden && modalMode === 'logout_confirm');
      if (modalOpen && els.modalError) {
        setModalError(errMsg);
        return;
      }
      if (isMobileLayout() && mobileActiveTab !== 'chat') {
        mobileActiveTab = 'chat';
        syncViewportLayout();
      }
    };
    try {
      const res = await apiFetch('/_r/api/v1/auth/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ self: true }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || (data && data.ok === false)) {
        const errMsg = (data && data.error) || `退出并吊销会话失败（HTTP ${res.status}），请重试。`;
        showLogoutFailure(errMsg);
        return;
      }
      closeModal();
      setAuthenticatedState(false);
      window.location.replace('/_r/pair');
    } catch (err) {
      const errMsg = err && err.message ? `退出并吊销失败: ${err.message}` : '无法连接 APT 网关，退出失败，请重试。';
      showLogoutFailure(errMsg);
    } finally {
      if (els.logoutBtn) els.logoutBtn.disabled = false;
      if (els.modalConfirm) els.modalConfirm.disabled = false;
      if (els.modalCancel) els.modalCancel.disabled = false;
    }
  }

  function startPolling() {
    stopPolling();
    if (!authenticated || isChatPaneHidden()) return;
    const scheduleNext = (delayMs) => {
      if (!authenticated || isChatPaneHidden()) return;
      pollTimer = setTimeout(tick, delayMs);
    };
    const tick = async () => {
      pollTimer = null;
      if (!authenticated || isChatPaneHidden()) return;
      if (activeCoordinatorId) {
        await loadCoordinatorMessages();
        scheduleNext(1200);
      } else {
        await loadHealth();
        scheduleNext(10000);
      }
    };
    scheduleNext(activeCoordinatorId ? 1200 : 10000);
  }

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  async function bootstrapSession() {
    try {
      const res = await fetch('/_r/api/v1/auth/session', {
        method: 'GET',
        credentials: 'same-origin',
        headers: { 'X-APT-Remote-Client': 'web' },
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !(data.authenticated ?? data.ok)) {
        setAuthenticatedState(false);
        return;
      }
      setAuthenticatedState(true, data);
      await loadProjects({ skipAutoMessages: true });
      if (activeCoordinatorId) {
        await loadCoordinatorMessages();
      } else {
        await loadHealth();
      }
      syncIframeProject(false);
      startPolling();
    } catch {
      setAuthenticatedState(false);
    }
  }

  // Event listeners
  if (els.projectSelect) {
    els.projectSelect.addEventListener('change', () => {
      selectProjectByCoordinatorId(els.projectSelect.value, true);
    });
  }

  if (els.themeBtn) {
    els.themeBtn.addEventListener('click', () => {
      applyShellTheme(currentTheme === 'dark' ? 'light' : 'dark');
    });
  }

  if (els.logoutBtn) {
    els.logoutBtn.addEventListener('click', () => {
      openModal('logout_confirm', {
        title: '退出并吊销当前远程会话？',
        desc: '退出后此浏览器令牌将立即失效，如需重新使用需在宿主机重新配对。',
        confirmLabel: '确认退出并吊销',
        cancelLabel: '取消',
      });
    });
  }

  if (els.retryAuthBtn) {
    els.retryAuthBtn.addEventListener('click', () => {
      void bootstrapSession();
    });
  }

  if (els.chatRefreshBtn) {
    els.chatRefreshBtn.addEventListener('click', () => {
      if (activeCoordinatorId) {
        void Promise.all([loadProjects(), loadCoordinatorMessages({ forceFull: true })]);
      } else {
        void Promise.all([loadHealth(), loadProjects()]);
      }
    });
  }

  if (els.emergencyCancelBtn) {
    els.emergencyCancelBtn.addEventListener('click', () => {
      void cancelCoordinator();
    });
  }

  if (els.chatCancelBtn) {
    els.chatCancelBtn.addEventListener('click', () => {
      void cancelCoordinator();
    });
  }

  for (const pill of document.querySelectorAll('.pt-slash-pill')) {
    pill.addEventListener('click', () => {
      if (!els.chatInput || els.chatInput.disabled) return;
      const prefix = String(pill.getAttribute('data-slash') || '');
      const cur = String(els.chatInput.value || '');
      els.chatInput.value = cur.startsWith(prefix) ? cur : `${prefix}${cur}`;
      els.chatInput.focus();
    });
  }

  if (els.chatInput) {
    els.chatInput.addEventListener('compositionstart', () => {
      isComposing = true;
    });
    els.chatInput.addEventListener('compositionend', () => {
      isComposing = false;
    });
    els.chatInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !isComposing) {
        event.preventDefault();
        void sendCoordinatorMessage('');
      }
    });
    els.chatInput.addEventListener('input', () => {
      // Reset logical request id only when user edits text without pending conflict
      if (!pendingBusyPayload) {
        activeClientRequestId = '';
      }
    });
  }

  if (els.chatSendForm) {
    els.chatSendForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void sendCoordinatorMessage('');
    });
  }

  if (els.mobileTabChat) {
    els.mobileTabChat.addEventListener('click', () => {
      mobileActiveTab = 'chat';
      syncViewportLayout();
      if (activeCoordinatorId) {
        void loadCoordinatorMessages();
      } else {
        void loadHealth();
      }
      startPolling();
    });
  }

  if (els.mobileTabPanel) {
    els.mobileTabPanel.addEventListener('click', () => {
      mobileActiveTab = 'panel';
      syncViewportLayout();
    });
  }

  if (els.modalCancel) {
    els.modalCancel.addEventListener('click', () => {
      if (modalMode === 'busy_send') {
        pendingBusyPayload = null;
      }
      closeModal();
    });
  }

  if (els.modalConfirm) {
    els.modalConfirm.addEventListener('click', () => {
      const mode = modalMode;
      if (mode === 'busy_send') {
        closeModal();
        void sendCoordinatorMessage('cancel_and_send');
      } else if (mode === 'logout_confirm') {
        void performLogout();
      }
    });
  }

  if (els.panelFrame) {
    els.panelFrame.addEventListener('load', () => {
      postToPanelFrame({
        type: 'theme-change',
        theme: buildThemePayload(currentTheme),
      });
    });
  }

  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin) return;
    if (!els.panelFrame || event.source !== els.panelFrame.contentWindow) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'apt-remote:toggle-conversation') {
      if (isMobileLayout()) {
        mobileActiveTab = 'chat';
        syncViewportLayout();
      }
      if (els.chatInput && !els.chatInput.disabled) {
        els.chatInput.focus();
      }
      void loadCoordinatorMessages();
    } else if (data.type === 'apt-remote:auth-required') {
      void bootstrapSession();
    } else if (data.type === 'apt-remote:ls-offline') {
      void loadHealth();
    }
  });

  window.addEventListener('resize', () => {
    syncViewportLayout();
    syncVisualViewportHeight();
  });

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncVisualViewportHeight);
    window.visualViewport.addEventListener('scroll', syncVisualViewportHeight);
  }

  document.addEventListener('visibilitychange', () => {
    if (!authenticated) return;
    if (isChatPaneHidden()) {
      stopPolling();
    } else {
      if (activeCoordinatorId) {
        void loadCoordinatorMessages();
      } else {
        void loadHealth();
      }
      startPolling();
    }
  });

  applyShellTheme(currentTheme);
  syncVisualViewportHeight();
  syncViewportLayout();
  void bootstrapSession();
})();
