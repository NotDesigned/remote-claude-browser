import { afterEach, describe, expect, it, vi } from "vitest";
import { createNodeBindings } from "./node-bindings";

afterEach(() => vi.restoreAllMocks());

describe("what is bound to proxy nodes", () => {
  it("counts the profiles and credentials bound to any of the nodes", () => {
    const bindings = createNodeBindings({
      profiles: () => [{ proxyId: "a" }, { proxyId: "b" }, { proxyId: "c" }, { proxyId: null }, {}],
      countCredentials: (ids) => ids.length,
      leaveNodes: async () => {},
      restoreCredentials: async () => [],
    });
    expect(bindings.usageForNodes(["a", "b"])).toEqual({ profiles: 2, credentials: 2 });
  });

  it("moves CPA credentials to changed nodes even when a browser could not leave them", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const restoreCredentials = vi.fn(async () => [{ code: "CPA_PROXY_RESTORE" }]);
    const bindings = createNodeBindings({
      profiles: () => [],
      countCredentials: () => 0,
      leaveNodes: async () => {
        throw new Error("chrome stuck");
      },
      restoreCredentials,
    });
    await expect(bindings.onChangedNodes(["a"])).rejects.toThrow("chrome stuck");
    expect(restoreCredentials).toHaveBeenCalledWith(["a"]);
    expect(error).toHaveBeenCalledOnce();
  });
});
