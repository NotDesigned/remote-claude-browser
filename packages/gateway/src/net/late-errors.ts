import type { ClientRequest } from "node:http";

/**
 * Between the end of an answer and its socket's return to the agent, Node has taken its own error
 * handler off the socket: an abort, a timeout or a reset just then is an uncaught exception, which
 * ends the gateway. The answer is complete by then, so there is nobody to tell.
 */
export function ignoreLateSocketErrors(request: ClientRequest): void {
  request.once("socket", (socket) => {
    const ignore = () => {};
    socket.on("error", ignore);
    request.once("close", () => socket.off("error", ignore));
  });
}
