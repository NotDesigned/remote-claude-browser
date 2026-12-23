// Loaded into the gateway of scripts/scroll-smoke.mts (node --import), never into a real one. The
// gateway fetches a page's pictures from public addresses only, and a fixture has none: the names
// of the fixture's sites (*.localhost, which Chromium itself takes to this computer) pass for
// public ones there. The pictures are still loaded by the remote browser.
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";

const { lookup } = dns;
dns.lookup = async (name, options) =>
  name.endsWith(".localhost") ? [{ address: "93.184.215.14", family: 4 }] : lookup(name, options);
syncBuiltinESMExports();
