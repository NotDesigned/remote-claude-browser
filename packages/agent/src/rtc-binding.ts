/**
 * The canvas WebRTC signal binding of the standalone (legacy-bridge) agent. A module of its own,
 * with no imports: config.ts and canvas-rtc.ts both need it, and the isolated RTC bundle, built
 * from canvas-rtc.ts, must not pull in config.ts and the protocol package with it.
 */
export const RTC_SIGNAL_BINDING_NAME = "__mirror_rtc_emit";
