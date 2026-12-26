/**
 * @mirror/protocol — the stable shared contracts.
 *
 * This package contains types and pure cross-component helpers. Zero runtime dependencies
 * (`@rrweb/types` is type-level). Changes affect the agent, gateway, and viewer together and
 * therefore require a reviewed protocol change. Do not add anything here that is not a
 * cross-component contract.
 */
export * from "./rrweb";
export * from "./agent";
export * from "./chunk";
export * from "./pieces";
export * from "./wire";
export * from "./api";
export * from "./editable";
export * from "./sheets";
export * from "./text-fields";
export * from "./voice";
export * from "./notify";
export * from "./passkey";
export * from "./asks";
export * from "./controls";
export * from "./script-animations";
export * from "./focus";
export * from "./viewport";
