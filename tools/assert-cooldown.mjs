// Cooldown store: reset-time parsing, per-key ids, persistence across restarts.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseResetDelay,
  cooldownDelayFor,
  failureCooldownDelay,
  keyFingerprint,
  keyCooldownId,
  createCooldownStore,
  SESSION,
  SHORT_COOLDOWN_MS,
  DEFAULT_QUOTA_COOLDOWN_MS,
  MONTHLY_COOLDOWN_MS,
  REGION_COOLDOWN_MS,
} from "../lib/cooldown.js";

let checks = 0;
const check = (name, fn) => {
  fn();
  checks++;
  console.log(`  ok  ${name}`);
};

check("explicit retry-after and reset-in hints are honoured", () => {
  assert.equal(parseResetDelay("Rate limited. Retry-After: 30 seconds"), 30_000);
  assert.equal(parseResetDelay("retry-after 120"), 120_000);
  assert.equal(parseResetDelay("quota exhausted; resets in 2 hours"), 7_200_000);
  assert.equal(parseResetDelay("reset in 30 minutes"), 1_800_000);
  const hour = 3_600_000;
  const now = Date.parse("2030-01-01T00:00:00Z");
  assert.equal(parseResetDelay("quota reset at 2030-01-01T01:00:00Z", now), hour);
  assert.equal(parseResetDelay("monthly quota reached"), MONTHLY_COOLDOWN_MS);
  assert.equal(parseResetDelay("something odd happened"), null);
});

check("the delay for a failure class matches its semantics", () => {
  assert.equal(cooldownDelayFor("auth", "invalid key"), SESSION);
  assert.equal(cooldownDelayFor("quota", "quota exceeded"), DEFAULT_QUOTA_COOLDOWN_MS);
  assert.equal(cooldownDelayFor("quota", "quota exceeded, retry-after: 120"), 120_000);
  assert.equal(cooldownDelayFor("bot-wall", "captcha"), SHORT_COOLDOWN_MS);
  assert.equal(cooldownDelayFor("transient", "socket hang up"), null);
  assert.equal(cooldownDelayFor("transient", "overloaded, retry-after 90"), 90_000);
  assert.equal(cooldownDelayFor("auth", "eligibility check failed"), REGION_COOLDOWN_MS);
});

check("the DDG bot-wall rest is configurable, the other classes are untouched", () => {
  const opts = { ddgBotWallMs: 1_800_000 };
  // DDG family + bot-wall + no reset/region hint -> the configurable rest.
  assert.equal(failureCooldownDelay("ddg", "bot-wall", "captcha", opts), 1_800_000);
  assert.equal(failureCooldownDelay("ddg-lite", "bot-wall", "anomaly detected", opts), 1_800_000);
  // A reset time in the message still wins, and so does a region lock.
  assert.equal(failureCooldownDelay("ddg", "bot-wall", "retry-after 120", opts), 120_000);
  assert.equal(failureCooldownDelay("ddg", "bot-wall", "not available in your region", opts), REGION_COOLDOWN_MS);
  // Other engines keep the upstream short bot-wall rest.
  assert.equal(failureCooldownDelay("bing", "bot-wall", "captcha", opts), SHORT_COOLDOWN_MS);
  // Other classes on DDG keep their semantics.
  assert.equal(failureCooldownDelay("ddg", "auth", "invalid key", opts), SESSION);
  assert.equal(failureCooldownDelay("ddg", "quota", "quota exceeded", opts), DEFAULT_QUOTA_COOLDOWN_MS);
  assert.equal(failureCooldownDelay("ddg", "transient", "socket hang up", opts), null);
  assert.equal(failureCooldownDelay("ddg", "transient", "overloaded", { ...opts, rateLimited: true }), SHORT_COOLDOWN_MS);
  // The option left at the upstream default, and zero meaning "no rest".
  assert.equal(failureCooldownDelay("ddg", "bot-wall", "captcha"), SHORT_COOLDOWN_MS);
  assert.equal(failureCooldownDelay("ddg", "bot-wall", "captcha", { ddgBotWallMs: 0 }), 0);
  // The engine list itself is configurable.
  assert.equal(failureCooldownDelay("serpapi", "bot-wall", "captcha", { ddgBotWallMs: 5, ddgBotWallEngines: ["serpapi"] }), 5);
  assert.equal(failureCooldownDelay("ddg", "bot-wall", "captcha", { ddgBotWallMs: 5, ddgBotWallEngines: [] }), SHORT_COOLDOWN_MS);
});

check("keys get a stable, distinct fingerprint", () => {
  assert.equal(keyFingerprint("sk-aaaa1111"), keyFingerprint("sk-aaaa1111"));
  assert.notEqual(keyFingerprint("sk-aaaa1111"), keyFingerprint("sk-bbbb2222"));
  assert.match(keyCooldownId("EXA_API_KEY", "sk-aaaa1111"), /^key:EXA_API_KEY:/);
  assert.notEqual(keyCooldownId("EXA_API_KEY", "a"), keyCooldownId("TAVILY_API_KEY", "a"));
});

check("a store cools, reports the remainder and clears", () => {
  const store = createCooldownStore({});
  assert.equal(store.isCooling("exa"), false);
  store.set("exa", 60_000, { reason: "quota exceeded", cls: "quota" });
  assert.equal(store.isCooling("exa"), true);
  assert.ok(store.remaining("exa") > 0);
  assert.equal(store.reasonFor("exa"), "quota exceeded");
  assert.equal(store.clear("exa"), true);
  assert.equal(store.isCooling("exa"), false);
  store.set("bing", 60_000);
  store.clear();
  assert.equal(store.isCooling("bing"), false);
});

check("finite cooldowns survive a restart, session ones do not", () => {
  const file = path.join(os.tmpdir(), `dsh-fs-cooldown-${process.pid}-${Date.now()}.json`);
  const t0 = Date.now();
  try {
    const first = createCooldownStore({ statePath: file, now: () => t0 });
    first.set("exa", 60_000, { reason: "quota", cls: "quota" });
    first.set("bing", SESSION, { reason: "bad key", cls: "auth" });

    const second = createCooldownStore({ statePath: file, now: () => t0 + 1_000 });
    assert.equal(second.isCooling("exa"), true);
    assert.equal(second.isCooling("bing"), false, "session cooldowns are in-memory only");
    assert.equal(second.reasonFor("exa"), "quota");

    const later = createCooldownStore({ statePath: file, now: () => t0 + 61_000 });
    assert.equal(later.isCooling("exa"), false, "expired entries are dropped");
  } finally {
    try {
      fs.unlinkSync(file);
    } catch {}
  }
});

check("per-key state is separate from the engine state", () => {
  const store = createCooldownStore({});
  const one = keyCooldownId("EXA_API_KEY", "sk-first-key-0001");
  const two = keyCooldownId("EXA_API_KEY", "sk-second-key-0002");
  store.set(one, 60_000, { reason: "quota", cls: "quota" });
  assert.equal(store.isCooling(one), true);
  assert.equal(store.isCooling(two), false, "a spent key must not cool its sibling");
  assert.equal(store.isCooling("exa"), false, "and it must not freeze the engine on its own");
});

// Wiring: the option reaches applyFailureCooldown through apply(). This runs a
// real provider.search against a stubbed fetch (DDG answers with its anomaly
// page), fully offline. DSH_HOME is redirected so the cooldown state file and
// any activity records land in a temp dir.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-fs-ddg-cooldown-"));
  process.env.DSH_HOME = tmp;
  process.env.DSH_FREE_SEARCH_ACTIVITY_NO_PERSIST = "1";
  const { apply, ALL_ENGINES, engineCooldowns } = await import("../lib/index.js");
  const originalFetch = globalThis.fetch;
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => body });
  globalThis.fetch = async (url) => {
    const host = new URL(String(url)).hostname;
    // apply() starts a background region lookup; it is not a search request.
    if (/cloudflare\.com|ip\.sb|ipinfo\.io/.test(host)) return reply(500, "");
    if (/duckduckgo\.com/.test(host)) return reply(202, "<html>anomaly detected, unusual traffic</html>");
    return reply(500, "");
  };
  const makeDdgProvider = (config = {}) => {
    engineCooldowns.clear();
    let provider;
    apply({
      logger: { info() {}, warn() {} },
      get() { return undefined; },
      inject() {},
      web: {
        searchProviderId: "custom-search", fetchProviderId: "custom-fetch",
        registerSearchProvider(value) { provider = value; },
        registerFetchProvider() {},
      },
    }, { provider: "ddg", cache: false, disabledEngines: ALL_ENGINES.filter((id) => id !== "ddg"), ...config });
    return provider;
  };
  const request = { query: "example query words", maxResults: 3 };
  try {
    // Default: the option is absent, the upstream short bot-wall rest applies.
    await makeDdgProvider({}).search(request).catch(() => {});
    const shortRest = engineCooldowns.remaining("ddg");
    assert.ok(shortRest > SHORT_COOLDOWN_MS - 5_000 && shortRest <= SHORT_COOLDOWN_MS,
      `default DDG bot-wall rest is ${shortRest}ms, expected ~${SHORT_COOLDOWN_MS}ms`);
    // Configured: the longer rest applies.
    await makeDdgProvider({ ddgBotWallCooldownMs: 1_800_000 }).search(request).catch(() => {});
    const longRest = engineCooldowns.remaining("ddg");
    assert.ok(longRest > 1_800_000 - 5_000 && longRest <= 1_800_000,
      `configured DDG bot-wall rest is ${longRest}ms, expected ~1800000ms`);
    checks += 2;
    console.log("  ok  the configured DDG bot-wall rest reaches the search chain");
    console.log("  ok  the default DDG bot-wall rest matches upstream");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

console.log(`OK: ${checks} cooldown checks passed`);
