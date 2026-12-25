import { describe, expect, it } from "vitest";
import { clientNetwork, createAttemptLimiter } from "./attempt-limiter";

function fixture() {
  const clock = { now: 1_800_000_000_000 };
  const limiter = createAttemptLimiter({ now: () => clock.now });
  /**
   * How many guesses at "admin", one by one for `minutes`, are let through to the password check;
   * with an own account, signing in with it between any two.
   */
  const guesses = (minutes: number, client: (index: number) => string, account?: string) => {
    let checked = 0;
    let own = false;
    for (let index = 0; index < minutes * 60 * 10; index++) {
      clock.now += 100;
      const attempt = limiter.begin({ ip: client(index), name: own ? account! : "admin" });
      if (!attempt) continue;
      if (own) attempt.succeed();
      else {
        attempt.fail();
        checked++;
      }
      own = !own && account !== undefined;
    }
    return checked;
  };
  return { clock, limiter, guesses };
}

describe("password check limits", () => {
  it("counts an IPv6 network as one client, and IPv4 in IPv6 as what it is", () => {
    expect(clientNetwork("2001:db8:1:2:aaaa::1")).toBe(clientNetwork("2001:DB8:1:2:ffff::9%eth0"));
    expect(clientNetwork("2001:db8:1:2::1")).not.toBe(clientNetwork("2001:db8:1:3::1"));
    expect(clientNetwork("::ffff:203.0.113.1")).toBe("203.0.113.1");
    expect(clientNetwork("203.0.113.1")).toBe("203.0.113.1");
    const { guesses } = fixture();
    expect(guesses(1, (index) => `2001:db8:1:2::${index.toString(16)}`)).toBeLessThan(10);
  });

  it("does not let an own account clear the guesses at another's", () => {
    const { clock, limiter, guesses } = fixture();
    expect(guesses(1, () => "203.0.113.1", "mallory")).toBeLessThan(10);
    // One's own mistakes are forgotten once the password was right.
    for (let index = 0; index < 5; index++) {
      clock.now += 30_000;
      limiter.begin({ ip: "203.0.113.2", name: "bob" })!.fail();
    }
    clock.now += 30_000;
    limiter.begin({ ip: "203.0.113.2", name: "bob" })!.succeed();
    limiter.begin({ ip: "203.0.113.2", name: "bob" })!.fail();
    clock.now += 500;
    limiter.begin({ ip: "203.0.113.2", name: "bob" })!.release();
    // And others' at the same address with time, also where somebody always signs in.
    for (let index = 0; index < 5; index++) {
      clock.now += 30_000;
      limiter.begin({ ip: "203.0.113.2", name: "typo" })!.fail();
    }
    for (let minutes = 0; minutes < 20; minutes++) {
      clock.now += 60_000;
      limiter.begin({ ip: "203.0.113.2", name: "bob" })!.succeed();
    }
    limiter.begin({ ip: "203.0.113.2", name: "carol" })!.fail();
    clock.now += 500;
    expect(limiter.begin({ ip: "203.0.113.2", name: "carol" })).toBeDefined();
  });

  it("bounds the guesses at one name from any number of networks, not for a known device", () => {
    const { clock, limiter, guesses } = fixture();
    const anywhere = (index: number) => `2001:db8:${index.toString(16)}::1`;
    expect(guesses(10, anywhere)).toBe(100);
    const stranger = { ip: "198.51.100.1", name: "admin" };
    expect(limiter.begin(stranger)).toBeUndefined();
    limiter.begin({ ...stranger, name: "bob" })!.release();
    const known = { ip: "198.51.100.2", name: "admin", holder: "device-1" };
    limiter.begin(known)!.fail();
    expect(limiter.begin(known)).toBeUndefined();
    // Its own limit goes with it to other addresses.
    expect(limiter.begin({ ...known, ip: "198.51.100.3" })).toBeUndefined();
    clock.now += 500;
    expect(limiter.begin(known)).toBeDefined();
    clock.now += 15 * 60_000;
    expect(limiter.begin(stranger)).toBeDefined();
  });

  it("does not let one client alone use up a name", () => {
    const { limiter, guesses } = fixture();
    expect(guesses(60, () => "203.0.113.1")).toBeGreaterThan(100);
    expect(limiter.begin({ ip: "198.51.100.1", name: "admin" })).toBeDefined();
  });

  it("keeps a place for known devices when strangers hold all", () => {
    const { limiter } = fixture();
    let held = 0;
    while (limiter.begin({ ip: `203.0.113.${held}`, name: `name-${held}` })) held++;
    expect(held).toBe(16);
    expect(limiter.begin({ ip: "198.51.100.1", name: "bob" })).toBeUndefined();
    const known = { ip: "198.51.100.1", name: "bob", holder: "device-1" };
    expect(limiter.begin(known)).toBeDefined();
    expect(limiter.begin(known)).toBeUndefined();
  });
});
