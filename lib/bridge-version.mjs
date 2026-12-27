// The published v0.5.0 components and source builds can share a version
// string without supporting the same actions. Keep the transport at v1.
export const bridgeRevision = 2;
export const compatibilityWarning = '扩展和本机服务版本不匹配。请使用同一份构建，等任务结束后重启本机服务，重新加载扩展并重连 MCP。';

export function compatiblePeer(localVersion, peer) {
  return peer?.bridgeRevision === bridgeRevision && peer.version === localVersion;
}
