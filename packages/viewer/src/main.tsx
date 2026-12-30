import { render } from "preact";
import { App } from "./app";
import { RECORDER_ADDRESS } from "./media/voice";
import "@rrweb/replay/dist/style.css";
import "./styles/tokens.css";
import "./styles/ui.css";
import "./styles/mirror.css";
import "./styles/shell.css";
import "./styles/picker.css";
import "./styles/panels.css";

// WebKit suppresses parent-installed input listeners in script-disabled frames. All modules
// are loaded now. Lock subsequent script execution and frame navigation before creating mirrors.
// All but one file of our own, by its whole address: each audio context loads the microphone's recorder
// anew, and in a page or a mirror that script does nothing (scripts/voice-whole-smoke.mts).
const replayPolicy = document.createElement("meta");
replayPolicy.httpEquiv = "Content-Security-Policy";
replayPolicy.content = `script-src ${RECORDER_ADDRESS}; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;
document.head.appendChild(replayPolicy);

render(<App />, document.getElementById("root")!);
