import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import {waitForPortal} from "../public/portal-reconnect.js";

test("a cold offline page waits for real readiness and reopens only once", async () => {
  const browser = Object.assign(new EventTarget(), {navigator:{onLine:false}}), page = new EventTarget();
  const timers = new Map(), requests = [];
  let next = 0, finish, reopened = 0;
  waitForPortal({browser,page, schedule:(fn,ms) => { timers.set(++next,{fn,ms}); return next; },
    cancel:id => timers.delete(id), reopen:() => { reopened++; },
    fetchReady:(path,options) => { requests.push({path,options}); return new Promise(resolve => {finish=resolve;}); }});
  assert.equal(requests.length,0);
  assert.equal([...timers.values()][0].ms,15000);
  browser.navigator.onLine = true;
  browser.dispatchEvent(new Event("online"));
  page.dispatchEvent(new Event("visibilitychange"));
  assert.equal(requests.length,1);
  assert.equal(requests[0].path,"/health/ready");
  assert.equal(requests[0].options.credentials,"omit");
  finish(Response.json({data:{status:"starting"}}));
  await new Promise(setImmediate);
  assert.equal(reopened,0);
  [...timers.values()][0].fn();
  finish(Response.json({data:{status:"ready"}}));
  await new Promise(setImmediate);
  browser.dispatchEvent(new Event("online"));
  assert.equal(reopened,1);
  assert.equal(requests.length,2);
  assert.equal(timers.size,0);
});

test("the service worker serves only public fallback resources offline, including the embedded host entry", async () => {
  const origin = "https://eats.example", handlers = {}, stored = new Map();
  const cache = {addAll:async urls => { for (const url of urls) stored.set(url,url); }, match:async url => stored.get(url)};
  const source = await readFile(new URL("../public/portal-sw.js",import.meta.url),"utf8");
  vm.runInNewContext(source,{URL,self:{location:{origin},addEventListener:(name,handler) => {handlers[name]=handler;}, skipWaiting:async()=>{}},
    caches:{open:async()=>cache}, fetch:async()=>{throw Error("Wi-Fi disconnected");}});
  let installed;
  handlers.install({waitUntil:work => {installed=work;}});
  await installed;
  assert.deepEqual([...stored.keys()].sort(),["/business/embedded/offline-portal.html","/business/offline-portal.html","/business/portal-reconnect.js"]);
  async function offline(path,mode) {
    let result;
    handlers.fetch({request:{method:"GET",url:origin+path,mode}, respondWith:work=>{result=work;}});
    return result;
  }
  assert.equal(await offline("/business/owner/dashboard","navigate"),"/business/offline-portal.html");
  assert.equal(await offline("/business/embedded/tablet-control","navigate"),"/business/embedded/offline-portal.html");
  assert.equal(await offline("/business/portal-reconnect.js","cors"),"/business/portal-reconnect.js");
  assert.equal(await offline("/api/auth/me","cors"),undefined);
});
