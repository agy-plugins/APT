/**
 * Zero-Fork Root Preload Shim for APT Remote Web Shell & iOS WKWebView.
 *
 * Served exclusively by the remote gateway at GET /preload.js before app.js runs.
 * Security invariants:
 * - Browser CSRF token stays strictly inside this IIFE closure (never on window).
 * - Plaintext Bearer tokens are never stored on window or WebStorage.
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

  // Strictly private closure state — NEVER exposed on window.
  let csrfToken = '';
  let sessionRole = '';
  let sessionHostName = '';
  let csrfPromise = null;
  let toastTimer = null;

  const searchParams = (() => {
    try {
      return new URLSearchParams(window.location.search || '');
    } catch {
      return new URLSearchParams();
    }
  })();

  let currentWorkspaceUris = (() => {
    const ws = String(searchParams.get('workspace') || '').trim();
    return ws ? [ws] : [];
  })();

  let currentConversationId = String(searchParams.get('conversationId') || '').trim();

  const workspaceListeners = new Set();
  const conversationListeners = new Set();
  const themeListeners = new Set();

  function getNativeBridgeObject() {
    try {
      const bridge = window.__APT_NATIVE_BRIDGE__;
      if (bridge && typeof bridge === 'object') return bridge;
    } catch {
      // ignore getter error
    }
    return null;
  }

  function getIosWebkitHandler() {
    try {
      const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.aptRemote;
      if (handler && typeof handler.postMessage === 'function') return handler;
    } catch {
      // ignore
    }
    return null;
  }

  function isNativeIosClient() {
    return Boolean(getNativeBridgeObject() || getIosWebkitHandler());
  }

  function hasNativeFetchBridge() {
    const bridge = getNativeBridgeObject();
    return Boolean(bridge && (typeof bridge.fetch === 'function' || typeof bridge.request === 'function'));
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

  function postToNativeBridge(action, payload) {
    const message = Object.assign({ type: action }, payload || {});
    const bridge = getNativeBridgeObject();
    if (bridge && typeof bridge.postMessage === 'function') {
      try {
        bridge.postMessage(message);
        return true;
      } catch {
        // fallback to WKScriptMessageHandler
      }
    }
    const handler = getIosWebkitHandler();
    if (handler) {
      try {
        handler.postMessage(message);
        return true;
      } catch {
        // ignore
      }
    }
    return false;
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

  function buildResponseFromNativeResult(result) {
    if (result instanceof Response) return result;
    const status = Number(result && result.status) || 200;
    const statusText = String((result && result.statusText) || '');
    const respHeaders = new Headers((result && result.headers) || {});
    let body = '';
    if (result && typeof result.bodyBase64 === 'string' && result.bodyBase64) {
      const bin = atob(result.bodyBase64);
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
          sessionRole = String(data.role || '');
          sessionHostName = String(data.hostName || '');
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

  function notifyResponseSignals(res, relUrl) {
    if (!res) return;
    if (res.status === 401) {
      postToParent({ type: 'apt-remote:auth-required', status: 401, url: relUrl });
      postToNativeBridge('authRequired', { status: 401, url: relUrl });
      return;
    }
    if (res.status === 503) {
      postToParent({ type: 'apt-remote:ls-offline', status: 503, url: relUrl });
      postToNativeBridge('lsOffline', { status: 503, url: relUrl });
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
      const bridge = getNativeBridgeObject();
      const invoker = typeof bridge.fetch === 'function' ? bridge.fetch.bind(bridge) : bridge.request.bind(bridge);
      const nativeHeaders = {};
      headers.forEach((v, k) => {
        if (k === 'x-apt-remote-client') {
          nativeHeaders['X-APT-Remote-Client'] = v;
        } else if (k === 'content-type') {
          nativeHeaders['Content-Type'] = v;
        } else {
          nativeHeaders[k] = v;
        }
      });
      const rawReply = await invoker(relUrl, {
        method,
        headers: nativeHeaders,
        body: reqInit.body === undefined ? null : reqInit.body,
      });
      const response = buildResponseFromNativeResult(rawReply);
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

  async function handleOpenFileFallback(target) {
    const filePath = extractDisplayPath(target);
    if (!filePath) {
      return { isError: true, error: 'Empty file path' };
    }
    const handledNative = postToNativeBridge('openFile', {
      uri: typeof target === 'object' && target && target.uri ? String(target.uri) : filePath,
      path: filePath,
    });
    postToParent({
      type: 'apt-remote:open-file',
      uri: typeof target === 'object' && target && target.uri ? String(target.uri) : filePath,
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

  function applyThemePayload(themePayload) {
    if (!themePayload || typeof themePayload !== 'object' || typeof document === 'undefined') return;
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
    const mode = String(themePayload.mode || '').toLowerCase();
    const isDark =
      typeof themePayload.isDark === 'boolean'
        ? themePayload.isDark
        : mode === 'dark' || (mode === 'light' ? false : null);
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

  function dispatchRemoteHostEvent(payload) {
    if (!payload || typeof payload !== 'object') return false;
    const type = String(payload.type || '');
    if (type === 'apt-remote:set-workspace' || type === 'setWorkspace' || type === 'workspace-change') {
      const uris = Array.isArray(payload.workspaceUris)
        ? payload.workspaceUris
        : (payload.workspace ? [payload.workspace] : []);
      applyWorkspaceUpdate(uris);
      return true;
    }
    if (type === 'apt-remote:set-conversation' || type === 'setConversation' || type === 'conversation-change') {
      applyConversationUpdate(payload.conversationId || '');
      return true;
    }
    if (type === 'apt-remote:set-theme' || type === 'setTheme' || type === 'theme-change') {
      applyThemePayload(payload.theme || payload);
      return true;
    }
    return false;
  }

  window.addEventListener('message', (event) => {
    if (!window.location || event.origin !== window.location.origin) return;
    const hasParent = Boolean(window.parent && window.parent !== window);
    if (hasParent ? event.source !== window.parent : event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'theme-change') {
      // Root shell may forward host-compatible theme-change messages; apply without double-looping.
      applyThemePayload(data.theme || data);
      return;
    }
    dispatchRemoteHostEvent(data);
  });

  if (!hasNativeFetchBridge()) {
    // Warm up session + CSRF in private closure immediately.
    void ensureSessionCsrf(false);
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
    agent: {
      async getConversationMetadata(convId) {
        const targetId = String(convId || '').trim();
        if (!targetId) return null;
        const res = await sidecarFetch('/_sidecar/get-conversation-metadata', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: targetId }),
        });
        if (!res.ok) return null;
        return res.json().catch(() => null);
      },
    },
    ui: {
      toggleConversation(targetConvId) {
        const convId = String(targetConvId || '').trim();
        if (convId) {
          applyConversationUpdate(convId);
        }
        postToNativeBridge('toggleConversation', { conversationId: convId });
        postToParent({ type: 'apt-remote:toggle-conversation', conversationId: convId });
        return { isError: false, conversationId: convId };
      },
      toggleAuxPane(options) {
        return handleOpenFileFallback(options);
      },
      openFile(target) {
        return handleOpenFileFallback(target);
      },
    },
    remote: {
      getClientMode() {
        return isNativeIosClient() ? 'ios' : 'web';
      },
      getSessionMeta() {
        return { role: sessionRole, hostName: sessionHostName };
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
