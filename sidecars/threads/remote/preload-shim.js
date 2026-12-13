/**
 * Zero-Fork Root Preload Shim for APT Remote Web Shell & Native iOS WKWebView (dec-405).
 *
 * Served exclusively by the remote gateway at GET /preload.js before app.js runs.
 * Security invariants:
 * - Zero plaintext `aptr_` bearer tokens in JS window, WebStorage, or closures.
 * - Browser CSRF token stays strictly inside this IIFE closure (never on window).
 * - postMessage listeners enforce e.origin === location.origin and e.source === parent/self.
 */
(function installAptRemotePreloadShim() {
  'use strict';

  if (typeof window === 'undefined') return;
  // Preserve authentic desktop sidecar preload if already installed without remote shim marker.
  if (window.sidecar && window.sidecar.__isAptRemoteShim !== true) {
    return;
  }

  const nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
  if (!nativeFetch) return;

  function getNativeBridge() {
    try {
      const b = window.__APT_NATIVE_BRIDGE__;
      if (b && typeof b === 'object') return b;
    } catch {
      // ignore getter error
    }
    return null;
  }

  function isDec405IosBridge(bridge) {
    return Boolean(
      bridge &&
        bridge.version === 1 &&
        bridge.platform === 'ios-wkwebview' &&
        typeof bridge.invoke === 'function',
    );
  }

  function getDirectAptBridgeHandler() {
    try {
      const h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.aptBridge;
      if (h && typeof h.postMessage === 'function') return h;
    } catch {
      // ignore
    }
    return null;
  }

  function getLegacyIosHandler() {
    try {
      const h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.aptRemote;
      if (h && typeof h.postMessage === 'function') return h;
    } catch {
      // ignore
    }
    return null;
  }

  const initialBridge = getNativeBridge();
  const hasDec405Bridge = isDec405IosBridge(initialBridge);

  // Strictly private closure state — NEVER exposed on window.
  let csrfToken = '';
  let sessionRole = hasDec405Bridge ? String(initialBridge.role || '').trim().toLowerCase() : '';
  let sessionHostName = hasDec405Bridge ? String(initialBridge.hostName || '').trim() : '';
  let csrfPromise = null;
  let cachedProjects = null;
  let toastTimer = null;
  let handlingSelfThemePostMessage = false;
  let boardReadySent = false;
  let nativeVisible = true;

  const searchParams = (() => {
    try {
      return new URLSearchParams(window.location.search || '');
    } catch {
      return new URLSearchParams();
    }
  })();

  let currentWorkspaceUris = (() => {
    const ws = String(searchParams.get('workspace') || '').trim();
    if (ws) return [ws];
    const nativeWs = hasDec405Bridge ? String(initialBridge.initialWorkspace || '').trim() : '';
    return nativeWs ? [nativeWs] : [];
  })();

  let currentConversationId = (() => {
    const cid = String(searchParams.get('conversationId') || '').trim();
    if (cid) return cid;
    return hasDec405Bridge ? String(initialBridge.initialConversationId || '').trim() : '';
  })();

  const workspaceListeners = new Set();
  const conversationListeners = new Set();
  const themeListeners = new Set();
  const visibilityListeners = new Set();

  function isNativeIosClient() {
    return Boolean(hasDec405Bridge || getNativeBridge() || getDirectAptBridgeHandler() || getLegacyIosHandler());
  }

  function hasNativeFetchBridge() {
    const bridge = getNativeBridge();
    if (isDec405IosBridge(bridge)) return true;
    return Boolean(bridge && (typeof bridge.fetch === 'function' || typeof bridge.request === 'function'));
  }

  async function invokeDec405(type, payload) {
    const bridge = getNativeBridge();
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    if (isDec405IosBridge(bridge)) {
      return bridge.invoke(type, safePayload);
    }
    const direct = getDirectAptBridgeHandler();
    if (direct) {
      return direct.postMessage({ v: 1, type: String(type || ''), payload: safePayload });
    }
    if (bridge && typeof bridge.postMessage === 'function') {
      return bridge.postMessage(Object.assign({ type: String(type || '') }, safePayload));
    }
    const legacy = getLegacyIosHandler();
    if (legacy) {
      return legacy.postMessage(Object.assign({ type: String(type || '') }, safePayload));
    }
    return null;
  }

  function postToParent(payload) {
    try {
      if (window.parent && window.parent !== window && window.location && window.location.origin) {
        window.parent.postMessage(payload, window.location.origin);
      }
    } catch {
      // ignore detached iframe postMessage failures
    }
  }

  function showShimToast(text, isError) {
    const msg = String(text || '').trim();
    if (!msg || typeof document === 'undefined' || !document.body) return;
    let toast = document.getElementById('apt-remote-shim-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'apt-remote-shim-toast';
      toast.setAttribute('role', 'status');
      toast.setAttribute('aria-live', 'polite');
      toast.style.position = 'fixed';
      toast.style.right = '14px';
      toast.style.bottom = '14px';
      toast.style.zIndex = '2147483000';
      toast.style.maxWidth = '320px';
      toast.style.padding = '8px 12px';
      toast.style.borderRadius = '8px';
      toast.style.fontSize = '12px';
      toast.style.lineHeight = '1.4';
      toast.style.fontFamily = 'var(--font-sans, system-ui, -apple-system, sans-serif)';
      toast.style.boxShadow = '0 6px 20px rgba(0, 0, 0, 0.28)';
      toast.style.pointerEvents = 'none';
      toast.style.transition = 'opacity 160ms ease';
      document.body.appendChild(toast);
    }
    toast.style.background = isError ? 'var(--destructive, #b91c1c)' : 'var(--card, #18181b)';
    toast.style.color = isError ? '#ffffff' : 'var(--foreground, #f4f4f5)';
    toast.style.border = isError
      ? '1px solid rgba(255,255,255,0.22)'
      : '1px solid var(--border, rgba(255,255,255,0.14))';
    toast.textContent = msg;
    toast.style.opacity = '1';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toast) toast.style.opacity = '0';
    }, 2600);
  }

  async function copyTextSafe(value) {
    const text = String(value || '');
    if (!text) return false;
    const bridge = getNativeBridge();
    if (isDec405IosBridge(bridge) || getDirectAptBridgeHandler()) {
      try {
        const res = await invokeDec405('copyText', { text });
        if (!res || res.ok !== false) return true;
      } catch {
        // fallback to Web clipboard APIs
      }
    }
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // fall through to textarea copy fallback
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'true');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function normalizeTargetUrl(input) {
    const raw = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '');
    if (!raw) throw new Error('Invalid request URL.');
    if (raw.startsWith('/')) {
      return raw;
    }
    const parsed = new URL(raw, window.location.origin);
    if (parsed.origin !== window.location.origin) {
      throw new Error('Cross-origin requests are forbidden in APT Remote preload.');
    }
    return `${parsed.pathname}${parsed.search}`;
  }

  function isMutatingMethod(method) {
    const m = String(method || 'GET').toUpperCase();
    return m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS';
  }

  function cloneHeaders(rawHeaders) {
    const headers = new Headers();
    if (!rawHeaders) return headers;
    if (rawHeaders instanceof Headers) {
      rawHeaders.forEach((v, k) => headers.set(k, v));
      return headers;
    }
    if (Array.isArray(rawHeaders)) {
      for (const pair of rawHeaders) {
        if (Array.isArray(pair) && pair.length >= 2) {
          headers.set(String(pair[0]), String(pair[1]));
        }
      }
      return headers;
    }
    if (typeof rawHeaders === 'object') {
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (v !== undefined && v !== null) {
          headers.set(String(k), String(v));
        }
      }
    }
    return headers;
  }

  function buildPlainHeadersRecord(headers) {
    const out = {};
    headers.forEach((v, k) => {
      if (k === 'x-apt-remote-client') {
        out['X-APT-Remote-Client'] = v;
      } else if (k === 'content-type') {
        out['Content-Type'] = v;
      } else {
        out[k] = v;
      }
    });
    return out;
  }

  function buildResponseFromNativeResult(result) {
    if (result instanceof Response) return result;
    const status = Number(result && result.status) || 200;
    const statusText = String((result && result.statusText) || '');
    const respHeaders = new Headers((result && result.headers) || {});
    let body = '';
    const b64Payload =
      result && result.isBase64 === true && typeof result.body === 'string'
        ? result.body
        : (result && typeof result.bodyBase64 === 'string' ? result.bodyBase64 : '');
    if (b64Payload) {
      const bin = atob(b64Payload);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        bytes[i] = bin.charCodeAt(i);
      }
      body = bytes;
    } else if (result && result.body !== undefined && result.body !== null) {
      body = typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
    } else if (result && typeof result.bodyText === 'string') {
      body = result.bodyText;
    }
    return new Response(body, { status, statusText, headers: respHeaders });
  }

  async function ensureSessionCsrf(forceRefresh) {
    if (!forceRefresh && csrfToken) return csrfToken;
    if (!forceRefresh && csrfPromise) return csrfPromise;
    csrfPromise = (async () => {
      try {
        const res = await nativeFetch('/_r/api/v1/auth/session', {
          method: 'GET',
          credentials: 'same-origin',
          headers: isNativeIosClient() ? { 'X-APT-Remote-Client': 'ios' } : { 'X-APT-Remote-Client': 'web' },
        });
        if (!res.ok) return '';
        const data = await res.json().catch(() => null);
        if (data && data.authenticated) {
          csrfToken = String(data.csrfToken || '');
          sessionRole = String(data.role || sessionRole || '').toLowerCase();
          sessionHostName = String(data.hostName || sessionHostName || '');
          return csrfToken;
        }
        return '';
      } catch {
        return '';
      } finally {
        csrfPromise = null;
      }
    })();
    return csrfPromise;
  }

  function cacheProjectsFromResponse(relUrl, res) {
    if (!res || !res.ok) return;
    if (!relUrl.startsWith('/_r/api/v1/projects') && !relUrl.startsWith('/_r/api/v1/summary')) return;
    void res
      .clone()
      .json()
      .then((json) => {
        if (json && Array.isArray(json.projects)) {
          cachedProjects = json.projects;
        }
      })
      .catch(() => {});
  }

  function notifyResponseSignals(res, relUrl) {
    if (!res) return;
    if (res.status === 401) {
      postToParent({ type: 'apt-remote:auth-required', status: 401, url: relUrl });
      if (!isDec405IosBridge(getNativeBridge())) {
        void invokeDec405('authRequired', { status: 401, url: relUrl }).catch(() => {});
      }
      return;
    }
    if (res.status === 503) {
      postToParent({ type: 'apt-remote:ls-offline', status: 503, url: relUrl });
      if (!isDec405IosBridge(getNativeBridge())) {
        void invokeDec405('lsOffline', { status: 503, url: relUrl }).catch(() => {});
      }
      return;
    }
    if (res.status === 403) {
      postToParent({ type: 'apt-remote:forbidden', status: 403, url: relUrl });
    }
  }

  async function sidecarFetch(input, init) {
    const relUrl = normalizeTargetUrl(input);
    const reqInit = init && typeof init === 'object' ? Object.assign({}, init) : {};
    const method = String(reqInit.method || (input instanceof Request ? input.method : 'GET') || 'GET').toUpperCase();
    const headers = cloneHeaders(reqInit.headers || (input instanceof Request ? input.headers : undefined));

    if (!headers.has('X-APT-Remote-Client')) {
      headers.set('X-APT-Remote-Client', isNativeIosClient() ? 'ios' : 'web');
    }

    if (hasNativeFetchBridge()) {
      const bridge = getNativeBridge();
      const nativeHeaders = buildPlainHeadersRecord(headers);
      let rawReply;
      if (isDec405IosBridge(bridge)) {
        const bodyArg =
          reqInit.body === undefined || reqInit.body === null
            ? undefined
            : (typeof reqInit.body === 'string' ? reqInit.body : JSON.stringify(reqInit.body));
        rawReply = await bridge.invoke('fetch', {
          url: relUrl,
          method,
          headers: nativeHeaders,
          ...(bodyArg !== undefined ? { body: bodyArg } : {}),
        });
      } else {
        const invoker = typeof bridge.fetch === 'function' ? bridge.fetch.bind(bridge) : bridge.request.bind(bridge);
        rawReply = await invoker(relUrl, {
          method,
          headers: nativeHeaders,
          body: reqInit.body === undefined ? null : reqInit.body,
        });
      }
      const response = buildResponseFromNativeResult(rawReply);
      cacheProjectsFromResponse(relUrl, response);
      notifyResponseSignals(response, relUrl);
      return response;
    }

    if (isMutatingMethod(method)) {
      const token = await ensureSessionCsrf(false);
      if (token && !headers.has('X-APT-Remote-CSRF')) {
        headers.set('X-APT-Remote-CSRF', token);
      }
    }

    let response = await nativeFetch(relUrl, {
      method,
      headers,
      body: reqInit.body,
      credentials: 'same-origin',
      signal: reqInit.signal,
      cache: reqInit.cache,
    });

    if (response.status === 403 && isMutatingMethod(method)) {
      const cloned = response.clone();
      const errBody = await cloned.json().catch(() => null);
      const errCode = String((errBody && (errBody.errorCode || errBody.code)) || '');
      if (
        errCode === 'forbidden_csrf' ||
        errCode === 'csrf_mismatch' ||
        errCode === 'csrf_required' ||
        errCode === 'csrf_invalid'
      ) {
        const refreshed = await ensureSessionCsrf(true);
        if (refreshed) {
          headers.set('X-APT-Remote-CSRF', refreshed);
          response = await nativeFetch(relUrl, {
            method,
            headers,
            body: reqInit.body,
            credentials: 'same-origin',
            signal: reqInit.signal,
            cache: reqInit.cache,
          });
        }
      }
    }

    cacheProjectsFromResponse(relUrl, response);
    notifyResponseSignals(response, relUrl);
    return response;
  }

  function extractDisplayPath(target) {
    let raw = '';
    if (typeof target === 'string') {
      raw = target;
    } else if (target && typeof target === 'object') {
      raw = String(target.uri || target.path || target.filePath || '');
    }
    raw = raw.trim();
    if (!raw) return '';
    if (raw.startsWith('file:///')) {
      try {
        const rest = decodeURIComponent(raw.slice('file:///'.length));
        if (/^[a-zA-Z]:[\\/]/.test(rest)) {
          return rest;
        }
        return `/${rest}`;
      } catch {
        return raw.slice('file://'.length);
      }
    }
    return raw;
  }

  function emitHaptic(style) {
    const valid = ['light', 'medium', 'success', 'warning', 'error'].includes(style) ? style : 'light';
    const bridge = getNativeBridge();
    if (isDec405IosBridge(bridge) || getDirectAptBridgeHandler()) {
      void invokeDec405('haptic', { style: valid }).catch(() => {});
      return true;
    }
    return false;
  }

  function notifyBoardReady(detail) {
    if (boardReadySent && !detail) return false;
    boardReadySent = true;
    const bridge = getNativeBridge();
    const payload = detail && typeof detail === 'object' ? detail : {};
    if (isDec405IosBridge(bridge) || getDirectAptBridgeHandler()) {
      void invokeDec405('boardReady', payload).catch(() => {});
      return true;
    }
    return false;
  }

  async function handleOpenFileFallback(target) {
    const rawUri =
      typeof target === 'string'
        ? target.trim()
        : String((target && (target.uri || target.path || target.filePath)) || '').trim();
    const filePath = extractDisplayPath(target);
    if (!filePath) {
      return { isError: true, error: 'Empty file path' };
    }
    const bridge = getNativeBridge();
    let handledNative = false;
    if (isDec405IosBridge(bridge) || getDirectAptBridgeHandler()) {
      try {
        await invokeDec405('openAuxFile', { tabType: 'fileView', uri: rawUri || filePath });
        handledNative = true;
      } catch {
        handledNative = false;
      }
      emitHaptic('light');
    } else if (bridge || getLegacyIosHandler()) {
      try {
        await invokeDec405('openFile', { uri: rawUri || filePath, path: filePath });
        handledNative = true;
      } catch {
        handledNative = false;
      }
    }
    postToParent({
      type: 'apt-remote:open-file',
      uri: rawUri || filePath,
      path: filePath,
    });
    const copied = await copyTextSafe(filePath);
    if (copied) {
      showShimToast(`已复制文件路径: ${filePath}`, false);
    } else if (!handledNative) {
      showShimToast(filePath, false);
    }
    return { isError: false, copied, handledNative, path: filePath };
  }

  function applyThemePayload(themePayload, options) {
    if (!themePayload || typeof themePayload !== 'object' || typeof document === 'undefined') return;
    const notifySelf = Boolean(options && options.notifySelf);
    const root = document.documentElement;
    const varMap = {
      background: '--background',
      foreground: '--foreground',
      card: '--card',
      cardForeground: '--card-foreground',
      muted: '--muted',
      mutedForeground: '--muted-foreground',
      border: '--border',
      accent: '--accent',
      accentForeground: '--accent-foreground',
    };
    for (const [key, cssVar] of Object.entries(varMap)) {
      const value = themePayload[key];
      if (typeof value === 'string' && value.trim()) {
        root.style.setProperty(cssVar, value.trim());
      }
    }
    const rawScheme = String(themePayload.scheme || themePayload.mode || '').toLowerCase();
    const isDark =
      typeof themePayload.isDark === 'boolean'
        ? themePayload.isDark
        : rawScheme === 'dark' || (rawScheme === 'light' ? false : null);
    if (typeof isDark === 'boolean') {
      root.classList.toggle('dark', isDark);
      root.dataset.theme = isDark ? 'dark' : 'light';
    }
    for (const listener of themeListeners) {
      try {
        listener(themePayload);
      } catch {
        // ignore listener failure
      }
    }
    if (notifySelf && window.location && window.location.origin) {
      handlingSelfThemePostMessage = true;
      try {
        window.postMessage(
          {
            type: 'theme-change',
            theme: Object.assign(
              {},
              themePayload,
              typeof isDark === 'boolean' ? { mode: isDark ? 'dark' : 'light', isDark } : {},
            ),
          },
          window.location.origin,
        );
      } catch {
        // ignore
      } finally {
        handlingSelfThemePostMessage = false;
      }
    }
  }

  function applyWorkspaceUpdate(nextWorkspaces) {
    const normalized = Array.isArray(nextWorkspaces)
      ? nextWorkspaces.map((item) => String(item || '').trim()).filter(Boolean)
      : (typeof nextWorkspaces === 'string' && nextWorkspaces.trim() ? [nextWorkspaces.trim()] : []);
    currentWorkspaceUris = normalized;
    try {
      const nextUrl = new URL(window.location.href);
      if (normalized[0]) {
        nextUrl.searchParams.set('workspace', normalized[0]);
      } else {
        nextUrl.searchParams.delete('workspace');
      }
      if (window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState(null, '', `${nextUrl.pathname}${nextUrl.search}`);
      }
    } catch {
      // ignore URL update issues
    }
    for (const listener of workspaceListeners) {
      try {
        listener(normalized.slice());
      } catch {
        // ignore listener failure
      }
    }
  }

  function applyConversationUpdate(nextConvId) {
    const convId = String(nextConvId || '').trim();
    currentConversationId = convId;
    try {
      const nextUrl = new URL(window.location.href);
      if (convId) {
        nextUrl.searchParams.set('conversationId', convId);
      } else {
        nextUrl.searchParams.delete('conversationId');
      }
      if (window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState(null, '', `${nextUrl.pathname}${nextUrl.search}`);
      }
    } catch {
      // ignore URL update issues
    }
    for (const listener of conversationListeners) {
      try {
        listener(convId);
      } catch {
        // ignore listener failure
      }
    }
  }

  function applyVisibilityUpdate(detail) {
    nativeVisible = !(detail && detail.visible === false);
    for (const listener of visibilityListeners) {
      try {
        listener({ visible: nativeVisible });
      } catch {
        // ignore
      }
    }
    if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function') {
      try {
        if (typeof CustomEvent === 'function') {
          document.dispatchEvent(new CustomEvent('apt-remote:visibility-change', { detail: { visible: nativeVisible } }));
        }
        if (typeof Event === 'function') {
          document.dispatchEvent(new Event('visibilitychange'));
        }
      } catch {
        // ignore
      }
    }
  }

  function dispatchRemoteHostEvent(payload) {
    if (!payload || typeof payload !== 'object') return false;
    const type = String(payload.type || '');
    if (type === 'apt-remote:set-workspace' || type === 'setWorkspace' || type === 'workspace-change' || type === 'workspaceChange') {
      const uris = Array.isArray(payload.uris)
        ? payload.uris
        : Array.isArray(payload.workspaceUris)
          ? payload.workspaceUris
          : (payload.workspace ? [payload.workspace] : []);
      applyWorkspaceUpdate(uris);
      if (payload.coordinatorId) {
        applyConversationUpdate(payload.coordinatorId);
      }
      return true;
    }
    if (type === 'apt-remote:set-conversation' || type === 'setConversation' || type === 'conversation-change' || type === 'conversationChange') {
      applyConversationUpdate(payload.conversationId || '');
      return true;
    }
    if (type === 'apt-remote:set-theme' || type === 'setTheme' || type === 'theme-change' || type === 'themeChange') {
      applyThemePayload(payload.theme || payload, { notifySelf: false });
      return true;
    }
    if (type === 'apt-remote:visibility-change' || type === 'visibilityChange') {
      applyVisibilityUpdate(payload);
      return true;
    }
    return false;
  }

  async function resolveReadonlyConversationMetadataFallback(targetId) {
    if (!Array.isArray(cachedProjects)) {
      try {
        const projRes = await sidecarFetch('/_r/api/v1/projects', { method: 'GET' });
        if (projRes.ok) {
          const data = await projRes.json().catch(() => null);
          if (data && Array.isArray(data.projects)) {
            cachedProjects = data.projects;
          }
        }
      } catch {
        // ignore fallback fetch errors
      }
    }
    const list = Array.isArray(cachedProjects) ? cachedProjects : [];
    const matched =
      list.find((p) => p && String(p.coordinatorId || '') === targetId) ||
      list.find((p) => p && currentWorkspaceUris[0] && String(p.workspacePath || '') === currentWorkspaceUris[0]) ||
      null;
    const workspaceUris = matched && matched.workspacePath
      ? [String(matched.workspacePath)]
      : currentWorkspaceUris.slice();
    return {
      conversationId: targetId,
      workspaceUris,
      title: matched ? String(matched.projectName || matched.title || '') : '',
      readonlyFallback: true,
    };
  }

  // Subscribe to dec-405 iOS WKWebView Native -> JS events via bridge.on(...)
  if (hasDec405Bridge && typeof initialBridge.on === 'function') {
    initialBridge.on('workspaceChange', (detail) => {
      const obj = detail && typeof detail === 'object' ? detail : {};
      const uris = Array.isArray(obj.uris)
        ? obj.uris
        : Array.isArray(obj.workspaceUris)
          ? obj.workspaceUris
          : (obj.workspace ? [obj.workspace] : []);
      applyWorkspaceUpdate(uris);
      if (obj.coordinatorId) {
        applyConversationUpdate(obj.coordinatorId);
      }
    });
    initialBridge.on('conversationChange', (detail) => {
      const cid = typeof detail === 'string' ? detail : String((detail && detail.conversationId) || '');
      applyConversationUpdate(cid);
    });
    initialBridge.on('themeChange', (detail) => {
      applyThemePayload(detail, { notifySelf: true });
    });
    initialBridge.on('visibilityChange', (detail) => {
      applyVisibilityUpdate(detail);
    });
    if (initialBridge.theme && typeof initialBridge.theme === 'object') {
      applyThemePayload(initialBridge.theme, { notifySelf: false });
    }
  }

  window.addEventListener('message', (event) => {
    if (handlingSelfThemePostMessage) return;
    if (!window.location || event.origin !== window.location.origin) return;
    const hasParent = Boolean(window.parent && window.parent !== window);
    if (hasParent ? event.source !== window.parent : event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'theme-change') {
      applyThemePayload(data.theme || data, { notifySelf: false });
      return;
    }
    dispatchRemoteHostEvent(data);
  });

  if (!hasNativeFetchBridge()) {
    // Warm up session + CSRF + role in private closure immediately.
    void ensureSessionCsrf(false);
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', () => {
      notifyBoardReady({ activeTab: 'board' });
    });
  }

  const sidecarApi = {
    __isAptRemoteShim: true,
    get conversationId() {
      return currentConversationId;
    },
    get activeConversationId() {
      return currentConversationId;
    },
    fetch: sidecarFetch,
    getWorkspaceUris() {
      return currentWorkspaceUris.slice();
    },
    onWorkspaceChange(callback) {
      if (typeof callback !== 'function') return () => {};
      workspaceListeners.add(callback);
      return () => workspaceListeners.delete(callback);
    },
    onConversationChange(callback) {
      if (typeof callback !== 'function') return () => {};
      conversationListeners.add(callback);
      return () => conversationListeners.delete(callback);
    },
    onThemeChange(callback) {
      if (typeof callback !== 'function') return () => {};
      themeListeners.add(callback);
      return () => themeListeners.delete(callback);
    },
    onVisibilityChange(callback) {
      if (typeof callback !== 'function') return () => {};
      visibilityListeners.add(callback);
      return () => visibilityListeners.delete(callback);
    },
    agent: {
      async getConversationMetadata(convId) {
        const targetId = String(convId || '').trim();
        if (!targetId) return null;
        const bridge = getNativeBridge();
        if (isDec405IosBridge(bridge)) {
          return invokeDec405('getConversationMetadata', { conversationId: targetId });
        }
        if (!sessionRole && !hasNativeFetchBridge()) {
          await ensureSessionCsrf(false);
        }
        if (sessionRole === 'readonly') {
          return resolveReadonlyConversationMetadataFallback(targetId);
        }
        const res = await sidecarFetch('/_sidecar/get-conversation-metadata', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: targetId }),
        });
        if (res.status === 403) {
          sessionRole = 'readonly';
          return resolveReadonlyConversationMetadataFallback(targetId);
        }
        if (!res.ok) return null;
        return res.json().catch(() => null);
      },
    },
    ui: {
      toggleConversation(targetConvId, opts) {
        const convId = String(targetConvId || '').trim();
        if (convId) {
          applyConversationUpdate(convId);
        }
        const payload = {
          conversationId: convId,
          ...(opts && typeof opts === 'object' && opts.threadId ? { threadId: String(opts.threadId) } : {}),
        };
        const bridge = getNativeBridge();
        if (isDec405IosBridge(bridge) || getDirectAptBridgeHandler() || bridge || getLegacyIosHandler()) {
          void invokeDec405('toggleConversation', payload).catch(() => {});
        }
        postToParent({ type: 'apt-remote:toggle-conversation', conversationId: convId });
        return { isError: false, conversationId: convId };
      },
      toggleAuxPane(options) {
        return handleOpenFileFallback(options);
      },
      openFile(target) {
        return handleOpenFileFallback(target);
      },
      copyText: copyTextSafe,
      haptic: emitHaptic,
      boardReady: notifyBoardReady,
    },
    remote: {
      getClientMode() {
        return isNativeIosClient() ? 'ios' : 'web';
      },
      getSessionMeta() {
        return { role: sessionRole, hostName: sessionHostName, visible: nativeVisible };
      },
      dispatchHostEvent: dispatchRemoteHostEvent,
    },
  };

  Object.defineProperty(window, 'sidecar', {
    value: sidecarApi,
    configurable: true,
    writable: true,
    enumerable: true,
  });
})();
