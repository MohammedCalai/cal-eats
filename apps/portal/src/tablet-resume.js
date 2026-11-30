// Edge may suspend timers while the Surface sleeps. Wake existing signed
// work immediately when the network or the visible page returns.
export function onTabletResume(wake, browser = globalThis.window, page = globalThis.document) {
  if (!browser || !page) return () => {};
  const visible = () => { if (!page.hidden && browser.navigator?.onLine !== false) wake(); };
  const restored = event => { if (event.persisted) visible(); };
  browser.addEventListener("online", wake);
  browser.addEventListener("pageshow", restored);
  page.addEventListener("visibilitychange", visible);
  page.addEventListener("resume", visible);
  return () => {
    browser.removeEventListener("online", wake);
    browser.removeEventListener("pageshow", restored);
    page.removeEventListener("visibilitychange", visible);
    page.removeEventListener("resume", visible);
  };
}
