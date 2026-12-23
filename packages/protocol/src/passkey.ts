/** A passkey kept for a browser profile, as its owner sees it. The key stays in the gateway. */
export interface SavedPasskey {
  id: string;
  /** The RP ID, such as `claude.ai`. */
  site: string;
  /** The account, as the site calls it: short, and fit to stand in the workbench's own text. */
  name: string;
  /** Milliseconds since the epoch. */
  createdAt: number;
}
