import test from "node:test";
import assert from "node:assert/strict";
import { createAutomaticTerminalClient } from "../src/terminal-client.js";
import { createBusinessBootstrap } from "../src/business-bootstrap.js";
import { createSurfacePresenceClient } from "../src/surface-presence-client.js";
import { onTabletResume } from "../src/tablet-resume.js";
import { api, setBusinessApiPrincipal } from "../src/api.js";
import { TerminalDevice } from "../../terminal-auth/src/device.js";
import { startBroker } from "../../terminal-auth/src/broker.js";

const TERMINAL = "a1111111-1111-4111-8111-111111111111", BUSINESS = "b2222222-2222-4222-8222-222222222222", RESTAURANT = "c3333333-3333-4333-8333-333333333333", ACTOR = "d4444444-4444-4444-8444-444444444444", SCREEN = "e5555555-5555-4555-8555-555555555555", OTHER = "f6666666-6666-4666-8666-666666666666";
const CSRF = "c".repeat(43), WINDOW = "w".repeat(43), NEXT_WINDOW = "n".repeat(43);
const NOW = Date.parse("2026-11-17T12:00:00.000Z");
const bootstrap = (paired = true) => ({ product: "calai-business-terminal", version: "1.0.0", paired, terminalId: paired ? TERMINAL : null, csrfToken: CSRF });
const session = (overrides = {}) => ({ principalKind: "terminal", terminalId: TERMINAL, businessId: BUSINESS, restaurantId: RESTAURANT, user: { id: ACTOR, role: "restaurant", name: "Arndale tablet", email: `terminal+${ACTOR}@device.calai.invalid` }, products: { calai: { active: true, linked: true, status: "active", sourceAccountId: "calai-source", connectionStatus: "connected", authExpiresAt: null }, "cal-eats": { active: true, linked: true, status: "active", sourceAccountId: RESTAURANT } }, windowProof: WINDOW, expiresAt: new Date(NOW + 3600000).toISOString(), ...overrides });
const response = (data, status = 200) => new Response(JSON.stringify(status < 400 ? { data } : { error: data }), { status, headers: { "content-type": "application/json" } });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
async function until(predicate) { for (let index = 0; index < 50 && !predicate(); index++) await new Promise(resolve => setImmediate(resolve)); assert.ok(predicate(), "Expected request was not made"); }
function fixture(overrides = {}) {
  const calls = [], queue = [], timers = new Map(); let timer = 0, now = NOW, permission = { state: "granted" }, remembered = false;
  const client = createAutomaticTerminalClient({ clock: () => now, screenIdFactory: () => SCREEN, permissionQuery: () => permission, discoveryHint: { read: () => remembered, write: value => { remembered = value; } }, schedule: (callback, delay) => { const id = ++timer; timers.set(id, { callback, delay }); return id; }, cancel: id => timers.delete(id), fetchImpl: (url, options) => { calls.push({ url, options }); const next = queue.shift(); if (!next) throw new Error("Unexpected request"); return typeof next === "function" ? next(url, options) : next; }, ...overrides });
  const ready = async (value = session()) => { queue.push(response(bootstrap()), response(value)); return client.connectAutomaticTerminal(); };
  return { client, calls, queue, timers, ready, setTime: value => { now = value; }, setPermission: value => { permission = value; }, setHint: value => { remembered = value; }, hint: () => remembered };
}

const refused = () => Promise.reject(new TypeError("Broker is not listening yet"));

test("a disconnected tablet cannot display a browser cookie's workspace during recovery", async t => {
  const browserRequest = t.mock.method(globalThis, "fetch", async () => response({business:"browser-account"}));
  setBusinessApiPrincipal("terminal");
  t.after(() => setBusinessApiPrincipal("human"));
  for (const path of ["/api/business/context", "/api/restaurant/restaurants"]) {
    await assert.rejects(api(path), error => error.code === "TERMINAL_SESSION_REQUIRED");
  }
  assert.equal(browserRequest.mock.callCount(), 0);
  assert.deepEqual(await api("/api/auth/me", {humanSession:true}), {business:"browser-account"});
  assert.equal(browserRequest.mock.callCount(), 1);
});
function pollClock() {
  let id = 0;
  const timers = new Map();
  const schedule = (run, delay) => { timers.set(++id, { run, delay }); return id; };
  const next = () => { const entry = timers.entries().next().value; assert.ok(entry); timers.delete(entry[0]); return entry[1]; };
  return { timers, schedule, next, cancel: handle => timers.delete(handle) };
}
function bootstrapFixture(client) {
  const clock = pollClock(), sessions = [], restored = [];
  const controller = createBusinessBootstrap({
    readHuman: async () => { throw Object.assign(Error("Signed out"), { status: 401 }); },
    connectTerminal: client.connectAutomaticTerminal, terminalStatus: client.terminalStatus,
    readTerminal: options => client.terminalApi("/api/auth/me", options), canDiscover: () => true,
    schedule: clock.schedule, cancel: clock.cancel, onSession: value => sessions.push(value), onSignOut: client.clearDiscoveryHint,
    onTerminal: value => restored.push(value)
  });
  return { ...clock, sessions, restored, controller };
}

test("cold startup renews an expired protected broker grant and opens the same Eats tablet", async t => {
  const origin = "https://eats.calai.info", calls = [], old = "o".repeat(43), fresh = "f".repeat(43);
  const scoped = session({ products: { calai: { active: false }, "cal-eats": { active: true } } });
  const device = new TerminalDevice({ identityPath: "unused", clock: () => NOW,
    keyFactory: () => ({ sign: async () => "s".repeat(86) }),
    fetchImpl: async (url, options) => {
      calls.push(url.pathname);
      if (url.pathname.endsWith("/operator-session")) return response({ ...scoped, token: fresh }, 201);
      assert.equal(url.pathname, "/api/auth/me");
      return options.headers["X-Cal-Eats-Terminal-Session"] === old
        ? response({ code: "TERMINAL_SESSION_EXPIRED" }, 401)
        : response(scoped);
    },
  });
  device.identity = { paired: true, terminalId: TERMINAL, businessId: BUSINESS };
  device.grant = { ...scoped, token: old };
  const broker = await startBroker({ device, origin, port: 0 });
  t.after(broker.stop);
  const f = fixture({ fetchImpl: (url, options) => fetch("http://127.0.0.1:" + broker.server.address().port +
    new URL(url).pathname, { ...options, headers: { ...options.headers, Origin: origin } }) });
  const boot = bootstrapFixture(f.client);
  await boot.controller.refresh();
  boot.controller.stop();
  assert.deepEqual(calls, ["/api/auth/me", "/api/terminal-devices/" + TERMINAL + "/operator-session", "/api/auth/me"]);
  assert.equal(boot.sessions.at(-1).user.id, ACTOR);
  assert.equal(boot.sessions.at(-1).principalKind, "terminal");
  assert.equal(boot.timers.size, 0);
});

test("the real four-slot broker serves a burst of tablet reads without delaying writes or sending a cancelled read", { timeout: 5000 }, async t => {
  const origin = "https://eats.calai.info", held = deferred(), firstTwo = deferred(), calls = [];
  let activeReads = 0, maximumReads = 0;
  const device = new TerminalDevice({ identityPath: "unused", clock: () => NOW,
    keyFactory: () => ({ sign: async () => "s".repeat(86) }),
    fetchImpl: async (url, options) => {
      calls.push({ method: options.method, path: url.pathname + url.search });
      if (options.method === "GET") {
        activeReads++;
        maximumReads = Math.max(maximumReads, activeReads);
        if (activeReads === 2) firstTwo.resolve();
        await held.promise;
        activeReads--;
      }
      return response({ ok: true });
    },
  });
  device.identity = { paired: true, terminalId: TERMINAL, businessId: BUSINESS };
  device.grant = { ...session(), token: "t".repeat(43) };
  const broker = await startBroker({ device, origin, port: 0 });
  t.after(() => { held.resolve(); broker.stop(); });
  const f = fixture({ fetchImpl: (url, options) => fetch("http://127.0.0.1:" + broker.server.address().port +
    new URL(url).pathname, { ...options, headers: { ...options.headers, Origin: origin } }) });
  await f.client.connectAutomaticTerminal();
  const root = "/api/restaurant/restaurants/" + RESTAURANT;
  const controller = new AbortController();
  const reads = ["placed", "accepted", "preparing", "ready", "out_for_delivery"].map(status =>
    f.client.terminalApi(root + "/orders?status=" + status));
  const cancelledPath = root + "/message-attention";
  const cancelled = assert.rejects(f.client.terminalApi(cancelledPath, { signal: controller.signal }), { code: "TERMINAL_ABORTED" });

  await firstTwo.promise;
  controller.abort();
  await cancelled;
  const mutation = "/api/restaurant/orders/" + OTHER + "/status";
  assert.deepEqual(await f.client.terminalApi(mutation, { method: "PATCH", body: { status: "ready" } }), { ok: true });
  assert.deepEqual(calls.map(value => value.method), ["GET", "GET", "PATCH"], "The write bypassed the held read queue");

  held.resolve();
  assert.deepEqual(await Promise.all(reads), Array.from({ length: 5 }, () => ({ ok: true })));
  assert.equal(maximumReads, 2);
  assert.equal(calls.some(call => call.path === cancelledPath), false);
  assert.equal(calls.filter(call => call.path === mutation).length, 1);
});

test("queued reads cannot leave their signed window after logout or a new device generation", async () => {
  for (const stop of ["clearDiscoveryHint", "disconnectLocalTerminal"]) {
    const f = fixture(), held = deferred();
    await f.ready();
    f.queue.push(() => held.promise, () => held.promise);
    const pending = Promise.allSettled([
      f.client.terminalApi("/api/business/context"),
      f.client.terminalApi("/api/business/dashboard"),
    ]);
    const queued = assert.rejects(f.client.terminalApi("/api/auth/me"), { code: "TERMINAL_CONTEXT_CHANGED" });
    await until(() => f.calls.length === 4);
    f.client[stop]();
    held.resolve(response({ ok: true }));
    await queued;
    await pending;
    assert.equal(f.calls.length, 4, "The old queued read never reached the broker");
  }
});

test("an expired read renews once before concurrent reads resume and never replays a write", async () => {
  const f = fixture();
  await f.ready();
  const path = "/api/restaurant/restaurants/" + RESTAURANT + "/orders";
  const check = deferred();
  f.queue.push(response({ code: "TERMINAL_SESSION_EXPIRED" }, 401), response(bootstrap()),
    response(session({ windowProof: NEXT_WINDOW })), () => check.promise);
  const obsolete = f.client.terminalApi(path);
  await until(() => f.calls.length === 6);
  assert.equal(f.client.terminalStatus().context, null, "No recovered scope before the signed identity check");
  assert.equal(f.client.canRequest(path), true, "Further reads use the pending signed connection");
  const concurrent = f.client.terminalApi("/api/business/context");
  const write = "/api/restaurant/orders/" + OTHER + "/status";
  await assert.rejects(f.client.terminalApi(write, { method: "PATCH", body: { status: "completed" } }),
    { code: "TERMINAL_SESSION_REQUIRED" });
  assert.equal(f.calls.length, 6);
  f.queue.push(response({ items: [] }), response({ id: BUSINESS }));
  check.resolve(response(session()));
  const values = await Promise.all([obsolete, concurrent]);
  assert.ok(values.some(value => Array.isArray(value.items)));
  assert.ok(values.some(value => value.id === BUSINESS));
  const reads = f.calls.slice(5).map(call => JSON.parse(call.options.body).path);
  assert.deepEqual(reads.sort(), ["/api/auth/me", "/api/business/context", path].sort());

  const ready = fixture();
  await ready.ready();
  ready.queue.push(response({ code: "TERMINAL_SESSION_EXPIRED" }, 401));
  await assert.rejects(ready.client.terminalApi(write, { method: "PATCH", body: { status: "completed" } }),
    { code: "TERMINAL_SESSION_EXPIRED" });
  assert.equal(ready.calls.length, 3);
});

test("stale grant renewal refuses changed scope, a revoked device, a second expiry and explicit sign-out", async () => {
  for (const condition of ["business", "restaurant", "operator", "signed-scope", "revoked", "twice", "signed-out", "new-generation"]) {
    const f = fixture();
    await f.ready();
    const local = session(condition === "business" ? { businessId: OTHER } :
      condition === "restaurant" ? { restaurantId: OTHER } : condition === "operator" ? { user: { ...session().user, id: OTHER } } : {});
    const cloud = deferred();
    f.queue.push(response({ code: "TERMINAL_SESSION_EXPIRED" }, 401), response(bootstrap()), response(local),
      condition === "signed-out" ? () => cloud.promise : condition === "signed-scope" ? response(session({ restaurantId: OTHER })) :
        condition === "revoked" ? response({ code: "TERMINAL_REVOKED" }, 403) : response(session()));
    if (condition === "twice") f.queue.push(response({ code: "TERMINAL_SESSION_EXPIRED" }, 401));

    const unsubscribe = condition === "new-generation" ? f.client.subscribe(snapshot => {
      if (snapshot.status === "ready" && f.calls.length === 6) f.client.disconnectLocalTerminal();
    }) : () => {};
    const operation = f.client.terminalApi("/api/business/context");
    if (condition === "signed-out") {
      await until(() => f.calls.length === 6);
      f.client.clearDiscoveryHint();
      cloud.resolve(response(session()));
    }
    await assert.rejects(operation);
    unsubscribe();
    assert.equal(f.client.terminalStatus().context, null, condition);
    const count = { business: 5, restaurant: 5, operator: 5, twice: 7 };
    assert.equal(f.calls.length, count[condition] ?? 6, condition);
  }
});

test("actual cold bootstrap retries a known granted tablet whose local broker is still starting", async () => {
  const f = fixture(); f.setHint(true);
  const coordinator = bootstrapFixture(f.client);
  f.queue.push(refused);
  await coordinator.controller.refresh();
  assert.equal(f.client.terminalStatus().paired, null);
  assert.equal(f.client.terminalStatus().startupRetryEligible, true);
  assert.equal(coordinator.sessions.at(-1).user, null);
  assert.equal(f.hint(), true);
  const retry = coordinator.next(); assert.equal(retry.delay, 5000);
  f.queue.push(response(bootstrap()), response(session()), response(session()));
  retry.run();
  await until(() => coordinator.sessions.at(-1)?.principalKind === "terminal");
  assert.equal(coordinator.sessions.at(-1).user.id, ACTOR);
  assert.equal(coordinator.timers.size, 0);
  assert.deepEqual(f.calls.map(call => new URL(call.url).pathname), ["/v1/bootstrap", "/v1/bootstrap", "/v1/automatic-session", "/v1/request"]);
  coordinator.controller.stop();
});

test("an already allowed managed tablet waits for its verified registration without acquiring any early permissions", async () => {
  const f = fixture(), coordinator = bootstrapFixture(f.client);
  f.queue.push(response({ ...bootstrap(false), managedSetupPending: true }));
  await coordinator.controller.refresh();
  assert.equal(f.client.terminalStatus().status, 'managed_setup');
  assert.equal(f.client.terminalStatus().context, null);
  assert.equal(coordinator.sessions.at(-1).user, null);
  const retry = coordinator.next();
  assert.equal(retry.delay, 5000);
  f.queue.push(response(bootstrap()), response(session()), response(session()));
  retry.run();
  await until(() => coordinator.sessions.at(-1)?.principalKind === 'terminal');
  assert.equal(coordinator.sessions.at(-1).user.id, ACTOR);
  assert.equal(coordinator.timers.size, 0);
  coordinator.controller.stop();
});

test("an open owner workspace reconnects after delayed managed setup only for its own business and granted permission", async () => {
  const f = fixture(), owner = { id: 'human-owner', role: 'restaurant' }, connected = [];
  const controller = createBusinessBootstrap({
    readHuman: async () => ({ user: owner }), connectTerminal: f.client.connectAutomaticTerminal,
    readTerminal: options => f.client.terminalApi('/api/auth/me', options), terminalStatus: f.client.terminalStatus,
    canDiscover: () => true, onTerminal: result => connected.push(result)
  });
  f.queue.push(response(bootstrap(false)));
  await controller.refresh();
  assert.equal(f.client.terminalStatus().status, 'unpaired');
  f.setPermission({ state: 'prompt' });
  await controller.observeManagedSetup(BUSINESS);
  assert.equal(f.calls.length, 1, 'a background setup poll cannot prompt a browser');
  f.setPermission({ state: 'granted' });
  f.queue.push(response(bootstrap()), response(session({ businessId: OTHER })));
  await controller.observeManagedSetup(BUSINESS);
  assert.equal(f.client.terminalStatus().context, null);
  assert.equal(connected.length, 0);
  f.queue.push(response(bootstrap()), response(session()), response(session()));
  await controller.observeManagedSetup(BUSINESS);
  assert.equal(connected.length, 1);
  assert.equal(connected[0].terminalContext.businessId, BUSINESS);
  controller.signOut();
  await controller.observeManagedSetup(BUSINESS);
  assert.equal(connected.length, 1, 'workspace polling must respect explicit logout');
});

test("a known tablet keeps trying through a prolonged cold start and reconnects as soon as the network returns", async () => {
  const f = fixture(); f.setHint(true);
  const coordinator = bootstrapFixture(f.client);
  const browser = new EventTarget(), page = new EventTarget();
  const remove = onTabletResume(coordinator.controller.wake, browser, page);
  const delays = [5000, 10000, 30000, ...Array(21).fill(60000)];
  f.queue.push(...Array(delays.length + 1).fill(refused));
  await coordinator.controller.refresh();
  for (const delay of delays) {
    const count = coordinator.sessions.length, retry = coordinator.next();
    assert.equal(retry.delay, delay); retry.run();
    await until(() => coordinator.sessions.length > count);
  }
  assert.equal(coordinator.timers.size, 1);
  assert.ok(coordinator.sessions.every(value => value.user === null));
  const staleTimer = [...coordinator.timers.values()][0], count = f.calls.length;
  const signed = deferred();
  f.queue.push(response(bootstrap()), response(session()), () => signed.promise);
  browser.dispatchEvent(new Event("online"));
  page.dispatchEvent(new Event("visibilitychange"));
  staleTimer.run();
  await until(() => f.calls.length === count + 3);
  assert.equal(coordinator.sessions.at(-1).user, null);
  signed.resolve(response(session()));
  await until(() => coordinator.sessions.at(-1)?.principalKind === "terminal");
  assert.equal(f.calls.length, count + 3);
  assert.equal(coordinator.timers.size, 0);
  remove();
  coordinator.controller.stop();
});

test("sign-out or revoked browser permission cancels both scheduled and wake-triggered discovery", async () => {
  for (const condition of ["signed-out", "denied"]) {
    const permission = Object.assign(new EventTarget(), { state: "granted" });
    const known = fixture({ permissionQuery: () => permission }); known.setHint(true);
    const boot = bootstrapFixture(known.client); known.queue.push(refused);
    await boot.controller.refresh();
    const waiting = boot.next();
    if (condition === "signed-out") boot.controller.signOut();
    else { permission.state = "denied"; permission.dispatchEvent(new Event("change")); }
    boot.controller.wake();
    waiting.run();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(known.calls.length, 1);
    assert.equal(known.hint(), false);
    boot.controller.stop();
  }
});

test("cold bootstrap never retries ordinary, unknown, prompt or denied browser discovery", async () => {
  for (const [permission, hint, calls] of [["granted", false, 1], ["unknown", true, 1], ["prompt", true, 0], ["denied", true, 0]]) {
    const f = fixture(); f.setPermission({ state: permission }); f.setHint(hint); f.queue.push(refused);
    const boot = bootstrapFixture(f.client);
    await boot.controller.refresh();
    boot.controller.wake();
    assert.equal(f.calls.length, calls, permission);
    assert.equal(boot.timers.size, 0, permission);
    assert.equal(f.client.terminalStatus().startupRetryEligible, false, permission);
    boot.controller.stop();
  }
});

test("actual Calai-only terminal automatically recovers signed reads without changing principal or issuing operations", async () => {
  for (const condition of ["recover", "other-business", "other-signed-user", "eats-scope", "signed-out"]) {
    const f = fixture(), boot = bootstrapFixture(f.client);
    const unsubscribe = f.client.subscribe(boot.controller.observeTerminal);
    const pure = session({ restaurantId: null, products: { calai: { active: true }, "cal-eats": { active: false } } });
    const initial = condition === "eats-scope" ? session() : pure;
    f.queue.push(response(bootstrap()), response(initial), response(initial));
    await boot.controller.refresh();
    assert.equal(boot.sessions.at(-1)?.principalKind, "terminal");
    f.queue.push(refused);
    await assert.rejects(f.client.terminalApi("/api/business/context"), error => error.code === "TERMINAL_LOCAL_UNAVAILABLE");
    if (condition === "eats-scope") assert.equal(boot.timers.size, 0);
    else {
      let retry = boot.next(); assert.equal(retry.delay, 5000);
      if (condition === "recover") {
        for (const delay of [10000, 30000, 60000, 60000]) {
          f.queue.push(refused);
          retry.run();
          await until(() => boot.timers.size > 0);
          retry = boot.next(); assert.equal(retry.delay, delay);
        }
      }
      if (condition === "signed-out") boot.controller.signOut();
      const recovered = condition === "other-business" ? { ...pure, businessId: OTHER } : pure;
      const signed = condition === "other-signed-user" ? { ...pure, user: { ...pure.user, id: OTHER } } : pure;
      f.queue.push(response(bootstrap()), response(recovered), response(signed));
      retry.run();
      if (condition === "recover") {
        await until(() => boot.restored.length === 1);
        assert.equal(boot.restored[0].restored, true);
        assert.equal(boot.restored[0].terminalContext.restaurantId, null);
        assert.equal(boot.sessions.length, 1);
        const signedRead = JSON.parse(f.calls.at(-1).options.body);
        assert.equal(signedRead.method, "GET");
        assert.equal(signedRead.path, "/api/auth/me");
      } else {
        if (condition === "other-business") {
          await until(() => f.client.terminalStatus().errorCode === "TERMINAL_LOCAL_INVALID");
          assert.equal(f.client.terminalStatus().context, null);
          assert.equal(f.calls.length, 6);
        } else if (condition === "other-signed-user") await until(() => f.calls.length === 7);
        else assert.equal(f.calls.length, 4);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(boot.restored.length, 0);
      }
    }
    assert.equal(boot.timers.size, 0);
    unsubscribe(); boot.controller.stop();
  }
});

test("actual operational presence reconnects the same tablet through fresh broker proof without replaying a failed heartbeat", async () => {
  for (const failure of [refused, response({ code: "TABLET_LOCAL_CSRF_REQUIRED" }, 403), response({ code: "TABLET_WINDOW_PROOF_REQUIRED" }, 403)]) {
    const f = fixture(); await f.ready();
    const clock = pollClock(), states = [], browser = new EventTarget(), page = new EventTarget();
    const client = createSurfacePresenceClient({ status: f.client.terminalStatus, request: f.client.terminalApi,
      reconnect: f.client.connectAutomaticTerminal, schedule: clock.schedule, cancel: clock.cancel, onState: state => states.push(state),
      subscribeWake: wake => onTabletResume(wake,browser,page) });
    const pendingOrders = () => response({ items: [] });
    const heartbeat = () => response({ heartbeatSeconds: 30 });
    f.queue.push(pendingOrders(), heartbeat());
    client.start({ businessId: BUSINESS, restaurantId: RESTAURANT });
    await until(() => states.at(-1)?.state === "reporting");
    f.queue.push(pendingOrders(), failure);
    clock.next().run();
    await until(() => states.at(-1)?.code);
    assert.equal(f.hint(), true, "A verified, granted connection keeps its discovery hint across a transient failure");
    assert.equal([...clock.timers.values()][0].delay, 5000);
    const nextCsrf = "z".repeat(43);
    f.queue.push(response({ ...bootstrap(), csrfToken: nextCsrf }), response(session({ windowProof: NEXT_WINDOW })), pendingOrders(), heartbeat());
    browser.dispatchEvent(new Event("online"));
    page.dispatchEvent(new Event("resume"));
    await until(() => states.filter(value => value.state === "reporting").length === 2);
    assert.equal(states.filter(value => value.state === "terminal_restored").length, 1);
    assert.deepEqual(f.calls.slice(6).map(call => new URL(call.url).pathname), ["/v1/bootstrap", "/v1/automatic-session", "/v1/request", "/v1/request"]);
    assert.equal(f.calls[7].options.headers["X-Calai-Terminal-CSRF"], nextCsrf);
    const fresh = f.calls.slice(8).map(call => JSON.parse(call.options.body));
    assert.equal(f.calls[9].options.headers["X-Calai-Terminal-Window"], NEXT_WINDOW);
    assert.match(fresh[0].path, /\/orders\/pending-confirmation/);
    const failedHeartbeat = JSON.parse(f.calls[5].options.body).body;
    assert.equal(fresh[1].body.sequence, failedHeartbeat.sequence + 1);
    client.stop();
    const count = f.calls.length;
    page.dispatchEvent(new Event("visibilitychange"));
    assert.equal(f.calls.length,count);
  }
});

test("cloud denial detected by another signed read or during reconnect stops actual presence", async () => {
  for (const condition of ["cloud-denied", "wrong-status", "during-reconnect"]) {
    const f = fixture(); await f.ready();
    const clock = pollClock(), states = [];
    const client = createSurfacePresenceClient({ status: f.client.terminalStatus, request: f.client.terminalApi,
      reconnect: f.client.connectAutomaticTerminal, schedule: clock.schedule, cancel: clock.cancel, onState: state => states.push(state) });
    f.queue.push(response({ items: [] }), response({ heartbeatSeconds: 30 }));
    client.start({ businessId: BUSINESS, restaurantId: RESTAURANT });
    await until(() => states.at(-1)?.state === "reporting");
    if (condition === "during-reconnect") {
      f.queue.push(refused); clock.next().run();
      await until(() => states.at(-1)?.code === "TERMINAL_LOCAL_UNAVAILABLE");
      f.queue.push(response(bootstrap()), response({ code: "TERMINAL_BUSINESS_UNAVAILABLE" }, 403));
      clock.next().run();
      await until(() => states.at(-1)?.code === "TERMINAL_BUSINESS_UNAVAILABLE");
      assert.equal(f.calls.length, 7);
    } else {
      const code = condition === "cloud-denied" ? "TERMINAL_SIGNATURE_EXPIRED" : "TABLET_LOCAL_CSRF_REQUIRED";
      f.queue.push(response({ code }, 401));
      await assert.rejects(f.client.terminalApi("/api/auth/me"), error => error.status === 401);
      clock.next().run();
      assert.equal(f.calls.length, 5);
    }
    assert.equal(clock.timers.size, 0);
    assert.equal(states.some(item => item.state === "terminal_restored"), false);
    client.stop();
  }
});

test("automatic sign-in returns a scoped safe identity and keeps all transport secrets in its closure", async () => {
  const f = fixture();
  const context = await f.ready(session({ serverToken: "never-return-server-token", user: { id: ACTOR, role: "restaurant", name: "Restaurant tablet", password: "never-return-password" }, products: { calai: { active: true, secret: "never-return-calai-secret", connectionStatus: "connected", authExpiresAt: null }, "cal-eats": { active: true } } }));
  assert.equal(context.principalKind, "terminal"); assert.equal(context.businessId, BUSINESS); assert.equal(context.screenId, SCREEN);
  assert.equal(Object.hasOwn(context, "windowProof"), false); assert.equal(Object.hasOwn(context, "serverToken"), false);
  assert.equal(Object.hasOwn(context.user, "password"), false); assert.equal(Object.hasOwn(context.products.calai, "secret"), false);
  const safe = JSON.stringify({ context, status: f.client.terminalStatus() });
  for (const secret of [CSRF, WINDOW, "never-return-server-token", "never-return-password", "never-return-calai-secret"]) assert.ok(!safe.includes(secret));
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].url, "http://127.0.0.1:17864/v1/bootstrap");
  assert.equal(f.calls[1].url, "http://127.0.0.1:17864/v1/automatic-session");
  assert.deepEqual(JSON.parse(f.calls[1].options.body), { screenId: SCREEN });
  assert.equal(f.calls[1].options.headers["X-Calai-Terminal-CSRF"], CSRF);
  for (const { options } of f.calls) { assert.equal(options.credentials, "omit"); assert.equal(options.redirect, "error"); assert.equal(options.cache, "no-store"); assert.equal(options.mode, "cors"); assert.equal(options.targetAddressSpace, "loopback"); assert.equal(options.headers.Authorization, undefined); assert.equal(options.headers.Cookie, undefined); }
  assert.equal(f.client.terminalStatus().status, "ready");
  context.products.calai.active = false; assert.equal(f.client.terminalStatus().context.products.calai.active, true);
  assert.equal(f.timers.size, 0);
});

test("terminal API unwraps JSON and forwards only a bounded JSON envelope and idempotency key", async () => {
  const f = fixture(); await f.ready(); f.queue.push(response({ saved: true }));
  const path = `/api/restaurant/orders/${OTHER}/status`;
  assert.deepEqual(await f.client.terminalApi(path, { method: "patch", credentials: "include", headers: { "Content-Type": "application/json", Accept: "application/json", "Idempotency-Key": "tablet-operation-123" }, body: JSON.stringify({ status: "confirmed" }) }), { saved: true });
  const sent = f.calls[2]; assert.equal(sent.url, "http://127.0.0.1:17864/v1/request");
  assert.deepEqual(JSON.parse(sent.options.body), { method: "PATCH", path, body: { status: "confirmed" }, headers: { "Idempotency-Key": "tablet-operation-123" } });
  assert.equal(sent.options.headers["X-Calai-Terminal-Window"], WINDOW);
  assert.equal(sent.options.credentials, "omit");
  f.queue.push(response({ id: ACTOR })); assert.deepEqual(await f.client.terminalApi("/api/auth/me"), { id: ACTOR });
  assert.deepEqual(JSON.parse(f.calls[3].options.body), { method: "GET", path: "/api/auth/me", body: null, headers: {} });
});

test("client rejects unsafe paths, another business, and human authentication targets", async () => {
  const f = fixture(); await f.ready(session({ products: { calai: { active: false }, "cal-eats": { active: true } } }));
  const paths = ["https://example.test/api/auth/me", "//example.test/api/auth/me", "/api/admin/users", "/api/native/business/auth/login", "/api/auth/login", "/api/restaurant/../admin/users", "/api/restaurant/%2e%2e/admin/users", "/api/restaurant/%2fadmin", "/api/restaurant/orders#fragment", "/api/restaurant/orders\n", "/api/restaurant//orders", `/api/restaurant/restaurants/${OTHER}/orders`, `/api/restaurant/orders?restaurantId=${OTHER}`, `/api/business/businesses/${OTHER}/orders`, `/api/business/orders?businessId=${OTHER}`];
  for (const path of paths) await assert.rejects(f.client.terminalApi(path), error => error.code === "TERMINAL_OPERATION_DENIED", path);
  await assert.rejects(f.client.terminalApi("/api/auth/me", { method: "POST" }), error => error.code === "TERMINAL_OPERATION_DENIED");
  await assert.rejects(f.client.terminalApi("/api/restaurant/orders", { method: "TRACE" }), error => error.code === "TERMINAL_OPERATION_DENIED");
  assert.equal(f.calls.length, 2);
});

test('product activation after bootstrap uses current signed server authority without dropping location safeguards',async()=>{
  const f=fixture();await f.ready(session({products:{calai:{active:false,linked:false},'cal-eats':{active:false,linked:false}}}));
  f.queue.push(response({code:'PRODUCT_INACTIVE',message:'Not enabled on this tablet'},403));
  await assert.rejects(f.client.terminalApi('/api/business/calai/orders'),error=>error.code==='PRODUCT_INACTIVE');assert.equal(f.client.terminalStatus().status,'ready');
  f.queue.push(response({code:'CALAI_AUTHORITY_REQUIRED',message:'Owner approval required'},403));
  await assert.rejects(f.client.terminalApi(`/api/business/accounts/${BUSINESS}/surface/heartbeat`, {
    method: 'POST', body: JSON.stringify({state: 'open_calai', configurationTabletId: TERMINAL, configurationRevision: 4}),
  }), error=>error.code==='CALAI_AUTHORITY_REQUIRED');
  assert.equal(f.client.terminalStatus().status,'ready');
  f.queue.push(response({items:[]}));assert.deepEqual(await f.client.terminalApi(`/api/restaurant/restaurants/${RESTAURANT}/orders`),{items:[]},'A later server activation is usable with the same location-bound device session');
  f.queue.push(response({items:[]}));assert.deepEqual(await f.client.terminalApi('/api/business/calai/orders'),{items:[]});
  await assert.rejects(f.client.terminalApi(`/api/restaurant/restaurants/${OTHER}/orders`),error=>error.code==='TERMINAL_OPERATION_DENIED');
  await assert.rejects(f.client.terminalApi('/api/business/orders',{method:'POST',body:{restaurantId:OTHER}}),error=>error.code==='TERMINAL_SCOPE_MISMATCH');
  assert.equal(f.calls.length,6);
});

test("body/header validation rejects credential leaks, raw uploads, invalid JSON and oversized requests before sending", async () => {
  const f = fixture(); await f.ready(); const path = "/api/business/orders";
  for (const headers of [{ Authorization: "Bearer owner-secret" }, { Cookie: "owner-cookie" }, { Origin: "https://example.test" }, { "X-Anything": "value" }, { "Content-Type": "multipart/form-data" }, { "Idempotency-Key": "bad key" }]) {
    await assert.rejects(f.client.terminalApi(path, { method: "POST", headers, body: "{}" }), error => /^TERMINAL_(?:HEADER|IDEMPOTENCY)_/.test(error.code));
  }
  for (const body of ["{", { value: NaN }, { value: undefined }, new FormData(), new Uint8Array([1, 2]), { callback: () => {} }]) await assert.rejects(f.client.terminalApi(path, { method: "POST", body }), error => error.code === "TERMINAL_BODY_INVALID");
  await assert.rejects(f.client.terminalApi(path, { method: "GET", body: "{}" }), error => error.code === "TERMINAL_BODY_INVALID");
  await assert.rejects(f.client.terminalApi(path, { method: "POST", body: { value: "x".repeat(65536) } }), error => error.code === "TERMINAL_BODY_TOO_LARGE");
  await assert.rejects(f.client.terminalApi(path, { method: "POST", body: { businessId: OTHER } }), error => error.code === "TERMINAL_SCOPE_MISMATCH");
  assert.equal(f.calls.length, 2); assert.equal(f.client.terminalStatus().status, "ready");
});

test("unreachable connection, unpaired tablet, offline cloud and revoked tablet are distinct without claiming missing software", async () => {
  const f = fixture(); f.queue.push(() => Promise.reject(new TypeError("Connection refused")));
  await assert.rejects(f.client.connectAutomaticTerminal(), error => error.code === "TERMINAL_LOCAL_UNAVAILABLE" && error.retryable);
  assert.equal(f.client.terminalStatus().status, "connection_unavailable");
  f.queue.push(response(bootstrap(false)));
  await assert.rejects(f.client.connectAutomaticTerminal(), error => error.code === "TABLET_NOT_ENROLLED");
  assert.equal(f.client.terminalStatus().status, "unpaired"); assert.equal(f.calls.length, 2);
  f.queue.push(response(bootstrap()), response({ code: "TABLET_NETWORK_UNAVAILABLE", message: "Cloud unavailable" }, 503));
  await assert.rejects(f.client.connectAutomaticTerminal(), error => error.code === "TABLET_NETWORK_UNAVAILABLE" && error.status === 503);
  assert.equal(f.client.terminalStatus().status, "offline"); assert.equal(f.client.terminalStatus().paired, true);
  f.queue.push(response(bootstrap()), response({ code: "TABLET_REVOKED", message: "Tablet revoked" }, 403));
  await assert.rejects(f.client.connectAutomaticTerminal(), error => error.code === "TABLET_REVOKED");
  assert.equal(f.client.terminalStatus().status, "revoked");
  await assert.rejects(f.client.terminalApi("/api/auth/me"), error => error.code === "TERMINAL_SESSION_REQUIRED");
  assert.ok(f.calls.every(call => call.url.startsWith("http://127.0.0.1:17864/")));
});

test("automatic session rejects owner/admin identities, mismatched device and screen, expired grants and secret fields", async () => {
  for (const change of [{ user: { id: ACTOR, role: "admin", name: "Administrator" } }, { user: { id: ACTOR, role: "owner", name: "Owner" } }, { principalKind: "human" }, { terminalId: OTHER }, { screenId: OTHER }, { expiresAt: new Date(NOW - 1).toISOString() }, { expiresAt: new Date(NOW + 48 * 3600000).toISOString() }, { windowProof: "short" }, { products: { calai: { active: "yes" } } }]) {
    const f = fixture(); f.queue.push(response(bootstrap()), response(session(change)));
    await assert.rejects(f.client.connectAutomaticTerminal(), error => error.code === "TERMINAL_LOCAL_INVALID");
    assert.equal(f.client.terminalStatus().context, null);
    await assert.rejects(f.client.terminalApi("/api/auth/me"), error => error.code === "TERMINAL_SESSION_REQUIRED");
  }
});

test("a disconnected startup cannot publish its late response over a newer automatic session", async () => {
  const f = fixture(), oldResponse = deferred(); f.queue.push(response(bootstrap()), oldResponse.promise);
  const first = f.client.connectAutomaticTerminal(); first.catch(() => {}); await until(() => f.calls.length === 2);
  f.client.disconnectLocalTerminal(); const next = await f.ready(session({ windowProof: NEXT_WINDOW }));
  oldResponse.resolve(response(session({ user: { id: ACTOR, role: "restaurant", name: "Old response" } })));
  await assert.rejects(first, error => error.code === "TERMINAL_CONTEXT_CHANGED");
  assert.equal(f.client.terminalStatus().context.user.name, next.user.name); assert.equal(f.client.terminalStatus().status, "ready");
  f.queue.push(response({ okay: true })); await f.client.terminalApi("/api/auth/me");
  assert.equal(f.calls.at(-1).options.headers["X-Calai-Terminal-Window"], NEXT_WINDOW);
});

test("a late rejection from an old window cannot clear the next window's grant", async () => {
  const f = fixture(); await f.ready(); const pending = deferred(); f.queue.push(pending.promise);
  const old = f.client.terminalApi("/api/auth/me"); old.catch(() => {}); await until(() => f.calls.length === 3);
  f.queue.push(response(bootstrap()), response(session({ windowProof: NEXT_WINDOW, screenId: OTHER })));
  await f.client.connectAutomaticTerminal({ screenId: OTHER });
  pending.resolve(response({ code: "TABLET_REVOKED", message: "Old rejection" }, 403));
  await assert.rejects(old, error => error.code === "TERMINAL_CONTEXT_CHANGED");
  assert.equal(f.client.terminalStatus().status, "ready"); assert.equal(f.client.terminalStatus().context.screenId, OTHER);
});

test("abort during automatic startup clears proofs and late completion cannot authenticate the page", async () => {
  const f = fixture(), controller = new AbortController(), pending = deferred(); f.queue.push(response(bootstrap()), pending.promise);
  const opening = f.client.connectAutomaticTerminal({ signal: controller.signal }); opening.catch(() => {}); await until(() => f.calls.length === 2);
  controller.abort(); await assert.rejects(opening, error => error.code === "TERMINAL_ABORTED");
  assert.equal(f.client.terminalStatus().context, null);
  pending.resolve(response(session())); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.client.terminalStatus().context, null); assert.equal(f.timers.size, 0);
  await f.ready(); assert.equal(f.client.terminalStatus().status, "ready");
});

test("a second startup caller can cancel its own wait without cancelling another active startup", async () => {
  const f = fixture(), pending = deferred(), secondController = new AbortController(); f.queue.push(response(bootstrap()), pending.promise);
  const first = f.client.connectAutomaticTerminal(); await until(() => f.calls.length === 2);
  const second = f.client.connectAutomaticTerminal({ signal: secondController.signal }); second.catch(() => {});
  secondController.abort(); await assert.rejects(second, error => error.code === "TERMINAL_ABORTED");
  pending.resolve(response(session())); await first;
  assert.equal(f.calls.length, 2); assert.equal(f.client.terminalStatus().status, "ready");
});

test("cancelling one view's API read does not sign the whole restaurant tablet out", async () => {
  const f = fixture(); await f.ready(); const controller = new AbortController(), pending = deferred(); f.queue.push(pending.promise);
  const reading = f.client.terminalApi("/api/business/orders", { signal: controller.signal }); reading.catch(() => {});
  await until(() => f.calls.length === 3); controller.abort();
  await assert.rejects(reading, error => error.code === "TERMINAL_ABORTED");
  pending.resolve(response({ old: true }));
  assert.equal(f.client.terminalStatus().status, "ready");
  f.queue.push(response({ current: true })); assert.deepEqual(await f.client.terminalApi("/api/auth/me"), { current: true });
  assert.equal(f.calls.at(-1).options.headers["X-Calai-Terminal-Window"], WINDOW);
});

test("timeout clears proofs, never replays a possibly accepted write, and requires explicit reconnect", async () => {
  const f = fixture(); await f.ready(); const pending = deferred(); f.queue.push(pending.promise);
  const writing = f.client.terminalApi("/api/business/orders", { method: "POST", body: "{}", headers: { "Idempotency-Key": "test-command-123" } }); writing.catch(() => {});
  await until(() => f.calls.length === 3); assert.equal(f.timers.size, 1);
  [...f.timers.values()][0].callback();
  await assert.rejects(writing, error => error.code === "TERMINAL_TIMEOUT");
  assert.equal(f.client.terminalStatus().status, "offline"); assert.equal(f.client.terminalStatus().context, null);
  await assert.rejects(f.client.terminalApi("/api/auth/me"), error => error.code === "TERMINAL_SESSION_REQUIRED");
  assert.equal(f.calls.length, 3);
  await f.ready(session({ windowProof: NEXT_WINDOW })); pending.resolve(response({ accepted: true }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.filter(call => call.url.endsWith("/v1/request") && JSON.parse(call.options.body).method === "POST").length, 1);
  assert.equal(f.client.terminalStatus().status, "ready"); assert.equal(f.timers.size, 0);
});

test("expiry is renewed before dispatch while ordinary operation denial keeps terminal authority intact", async () => {
  const f = fixture(); await f.ready(); f.setTime(NOW + 3540001);
  f.queue.push(response(bootstrap()), response(session({ windowProof: NEXT_WINDOW, expiresAt: new Date(NOW + 7200000).toISOString() })), response({ code: "TABLET_OPERATION_DENIED", message: "Owner permission required" }, 403));
  await assert.rejects(f.client.terminalApi("/api/business/orders"), error => error.code === "TABLET_OPERATION_DENIED" && error.status === 403);
  assert.equal(f.calls.length, 5); assert.equal(f.calls[4].options.headers["X-Calai-Terminal-Window"], NEXT_WINDOW);
  assert.equal(f.client.terminalStatus().status, "ready");
  f.queue.push(response({ code: "TERMINAL_REVOKED", message: "Device revoked" }, 403));
  await assert.rejects(f.client.terminalApi("/api/auth/me"), error => error.code === "TERMINAL_REVOKED");
  assert.equal(f.client.terminalStatus().status, "revoked"); assert.equal(f.client.terminalStatus().context, null);
});

test("oversized or non-JSON broker responses cannot leave an authenticated context", async () => {
  for (const invalid of [new Response("not-json", { headers: { "content-type": "text/html" } }), new Response("{}", { headers: { "content-type": "application/json", "content-length": String(1024 * 1024 + 1) } }), new Response("x".repeat(1024 * 1024 + 1), { headers: { "content-type": "application/json" } })]) {
    const f = fixture(); f.queue.push(response(bootstrap()), invalid);
    await assert.rejects(f.client.connectAutomaticTerminal(), error => error.code === "TERMINAL_LOCAL_INVALID");
    assert.equal(f.client.terminalStatus().context, null); assert.equal(f.timers.size, 0);
  }
});

test("automatic startup does not prompt or contact loopback for prompt, denied or unsupported permissions", async () => {
  for (const state of ["prompt", "denied", "unknown"]) {
    const f = fixture(); f.setPermission({ state });
    if (state !== "unknown") f.setHint(true);
    await assert.rejects(f.client.connectAutomaticTerminal(), error => error.code === (state === "denied" ? "TERMINAL_PERMISSION_DENIED" : "TERMINAL_PERMISSION_REQUIRED"));
    assert.equal(f.calls.length, 0);
    assert.equal(f.client.terminalStatus().context, null);
    assert.equal(f.client.terminalStatus().status, state === "denied" ? "permission_denied" : "permission_required");
    assert.equal(f.timers.size, 0);
  }
});

test("trusted connection starts the actual fetch before any permission query and still validates the native identity", async () => {
  const permission = deferred(); let queries = 0;
  const f = fixture({ permissionQuery: () => { queries++; return permission.promise; } });
  f.queue.push(response(bootstrap()), response(session()));
  const opening = f.client.connectAutomaticTerminal({ userInitiated: true });
  assert.equal(f.calls.length, 1, "The first fetch must happen in the caller's click stack");
  assert.equal(queries, 0, "No asynchronous permission lookup may precede the prompting fetch");
  await until(() => queries === 1);
  assert.equal(f.client.terminalStatus().context, null);
  permission.resolve({ state: "granted" });
  await opening;
  assert.equal(f.client.terminalStatus().status, "ready");
  assert.equal(f.hint(), true);
});

test("denied permission can be rechecked on the same page without treating permission as terminal authority", async () => {
  const f = fixture(); f.setPermission({ state: "denied" });
  await assert.rejects(f.client.connectAutomaticTerminal(), error => error.code === "TERMINAL_PERMISSION_DENIED");
  f.setPermission({ state: "granted" });
  assert.equal(await f.client.recheckLoopbackPermission(), "granted");
  assert.equal(f.client.terminalStatus().status, "unchecked");
  assert.equal(f.client.terminalStatus().context, null);
  assert.equal(f.calls.length, 0);
  await f.ready();
  assert.equal(f.calls.length, 2);
});

test("a fresh signed connection alone can persist a discovery-only compatibility hint for unsupported browsers", async () => {
  let remembered = false;
  const discoveryHint = { read: () => remembered, write: value => { remembered = value; } };
  const f = fixture({ permissionQuery: () => ({ state: "unknown" }), discoveryHint });
  f.queue.push(response(bootstrap()), response(session()));
  await f.client.connectAutomaticTerminal({ userInitiated: true });
  assert.equal(remembered, true);
  const restarted = fixture({ permissionQuery: () => ({ state: "unknown" }), discoveryHint });
  await restarted.ready();
  assert.equal(restarted.client.terminalStatus().status, "ready");
  restarted.client.disconnectLocalTerminal();
  assert.equal(remembered, false, "Explicit local sign-out must clear the compatibility hint");
  remembered = true;
  const forged = fixture({ permissionQuery: () => ({ state: "unknown" }), discoveryHint });
  forged.queue.push(response(bootstrap()), response(session({ principalKind: "human", user: { id: ACTOR, role: "admin", name: "Ordinary login" } })));
  await assert.rejects(forged.client.connectAutomaticTerminal(), error => error.code === "TERMINAL_LOCAL_INVALID");
  assert.equal(forged.client.terminalStatus().context, null);
  assert.equal(remembered, false);
});

test("a failed compatibility probe clears its hint and cannot create a permission-prompt retry loop", async () => {
  const f = fixture(); f.setPermission({ state: "unknown" }); f.setHint(true);
  f.queue.push(() => Promise.reject(new TypeError("Synthetic inaccessible transport")));
  await assert.rejects(f.client.connectAutomaticTerminal(), error => error.code === "TERMINAL_LOCAL_UNAVAILABLE");
  assert.equal(f.hint(), false);
  assert.equal(f.client.terminalStatus().status, "connection_unavailable");
  await assert.rejects(f.client.connectAutomaticTerminal(), error => error.code === "TERMINAL_PERMISSION_REQUIRED");
  assert.equal(f.calls.length, 1);
});

test("permission revocation clears live proofs; granting it again never marks the tablet ready by itself", async () => {
  const permission = Object.assign(new EventTarget(), { state: "granted" });
  const f = fixture({ permissionQuery: () => permission });
  await f.ready();
  const snapshots = []; const unsubscribe = f.client.subscribe(value => snapshots.push(value));
  permission.state = "denied"; permission.dispatchEvent(new Event("change"));
  assert.equal(f.client.terminalStatus().status, "permission_denied");
  assert.equal(f.client.terminalStatus().context, null);
  assert.equal(f.hint(), false);
  await assert.rejects(f.client.terminalApi("/api/auth/me"), error => error.code === "TERMINAL_SESSION_REQUIRED");
  permission.state = "granted"; permission.dispatchEvent(new Event("change"));
  assert.equal(f.client.terminalStatus().status, "unchecked");
  assert.equal(f.client.terminalStatus().context, null);
  assert.equal(f.calls.length, 2);
  assert.ok(!snapshots.some(value => value.permission === "denied" && value.context));
  assert.ok(!JSON.stringify(snapshots).includes(WINDOW));
  unsubscribe();
  await f.ready();
});

test("a stalled permission query times out without a loopback request or an authenticated context", async () => {
  const f = fixture({ permissionQuery: () => new Promise(() => {}) });
  const opening = f.client.connectAutomaticTerminal(); opening.catch(() => {});
  await until(() => f.timers.size === 1);
  [...f.timers.values()][0].callback();
  await assert.rejects(opening, error => error.code === "TERMINAL_PERMISSION_REQUIRED");
  assert.equal(f.calls.length, 0);
  assert.equal(f.client.terminalStatus().context, null);
  assert.equal(f.timers.size, 0);
});

test("the sign-out latch can forget discovery immediately without destroying proof needed for signed logout", async () => {
  const f = fixture(); await f.ready();
  assert.equal(f.hint(), true);
  f.client.clearDiscoveryHint();
  assert.equal(f.hint(), false);
  assert.equal(f.client.terminalStatus().status, "ready");
  f.queue.push(response({ state: "signed_out" }));
  await f.client.terminalApi(`/api/business/accounts/${BUSINESS}/surface/heartbeat`, { method: "POST", body: { sequence: 1, state: "signed_out" } });
  assert.equal(f.calls.at(-1).options.headers["X-Calai-Terminal-Window"], WINDOW);
  f.client.disconnectLocalTerminal();
  assert.equal(f.client.terminalStatus().context, null);
  assert.equal(f.hint(), false);
});
