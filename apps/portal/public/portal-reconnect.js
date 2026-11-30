// This page can load before React or the signed tablet connection exists.
// Only the public readiness response is read. The original route handles login.
export function waitForPortal({browser, page, fetchReady, schedule, cancel, reopen}) {
  let timer, checking = false, stopped = false;
  function stop() {
    stopped = true;
    cancel(timer);
    browser.removeEventListener("online", check);
    browser.removeEventListener("pageshow", check);
    page.removeEventListener("visibilitychange", visible);
  }
  function visible() { if (!page.hidden) void check(); }
  async function check() {
    if (stopped || checking) return;
    checking = true;
    cancel(timer);
    try {
      if (browser.navigator.onLine === false) return;
      const response = await fetchReady("/health/ready", {credentials:"omit", cache:"no-store",
        redirect:"error", signal:AbortSignal.timeout(8000)});
      if (response.ok && (await response.json())?.data?.status === "ready" && !stopped) {
        stop();
        reopen();
      }
    } catch { /* Keep waiting if Wi-Fi or the service is unavailable. */ }
    finally {
      checking = false;
      if (!stopped) timer = schedule(check, 15000);
    }
  }
  browser.addEventListener("online", check);
  browser.addEventListener("pageshow", check);
  page.addEventListener("visibilitychange", visible);
  void check();
  return stop;
}

if (typeof window !== "undefined") {
  waitForPortal({browser:window, page:document, fetchReady:fetch, schedule:setTimeout, cancel:clearTimeout,
    reopen:() => /\/offline-portal\.html$/.test(location.pathname) ? location.replace("/business/") : location.reload()});
}
