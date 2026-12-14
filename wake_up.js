// Auto wake-up & ntfy push disabled per Nanxin's request (2026-12-14)
// Active messaging is now handled natively inside Operit.
console.log("🔕 [Dylan Heartbeat] Sealos 侧 ntfy 主动发消息功能已停用（已移交 Operit 处理），不再消耗后台唤醒 Token。");
setInterval(() => {}, 3600_000);
