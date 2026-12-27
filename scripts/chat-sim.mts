// pnpm run sim [port]: serves the site to test on (fixtures/chat-sim/index.html) on this computer and says
// where, for a look at it in a browser. A phone it is in the developer tools' device toolbar.
import { startChatSim } from "./lib/chat-sim.mts";

const sim = await startChatSim(Number(process.argv[2] ?? 8790));
for (const [page, what] of [
  ["/chat", "a new chat"],
  ["/chat/garden", "a chat under way"],
  ["/code", "the coding start page"],
  ["/code/garden", "a coding conversation"],
] as const)
  console.log(`${sim.address(page, { messages: 200 })}  ${what}`);
