/**
 * Antigravity Execution Engine Adapter
 * Thin wrapper around existing Antigravity LS / agentapi / transcript lifecycle,
 * ensuring 100% backward compatibility and zero behavior regressions.
 */
export function createAntigravityEngineAdapter(handlers = {}) {
  return {
    name: 'antigravity',
    getCapabilities(thread) {
      return {
        openInMain: Boolean(thread?.conversationId),
        inlinePreview: true,
        followUp: true,
        cancel: true,
      };
    },
    dispatch: handlers.dispatch,
    syncStatus: handlers.syncStatus,
    getMessages: handlers.getMessages,
    sendMessage: handlers.sendMessage,
    cancel: handlers.cancel,
    extractCompletion: handlers.extractCompletion,
    peekActivity: handlers.peekActivity,
    archiveCleanup: handlers.archiveCleanup || (async () => ({ ok: true })),
  };
}
