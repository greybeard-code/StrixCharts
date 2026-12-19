// Tiny driver for a throwaway headless Edge/Chrome (own profile in the temp folder, not your browser).
// STRIX_BROWSER = path of the browser to use; otherwise Edge or Chrome from their usual places on Windows, macOS and Linux.
import { spawn } from "node:child_process"; import fs from "node:fs";
import os from "node:os"; import path from "node:path";
const S = path.join(os.tmpdir(), "orderflow-standin"); // browser profile and screenshots
function browserPath() {
  if (process.env.STRIX_BROWSER) return process.env.STRIX_BROWSER;
  const found = {
    win32: ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe"],
    darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
  }[process.platform] ?? ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"];
  const p = found.find((f) => fs.existsSync(f));
  if (!p) throw new Error("No Edge/Chrome found: set STRIX_BROWSER to the browser's executable");
  return p;
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function launch(w = 1720, h = 960, port = Number(process.env.CDP_PORT ?? 9333)) {
  // (CDP_PORT / CDP_PROFILE: a second browser for tests that run side by side)
  const proc = spawn(browserPath(), ["--headless=new", "--hide-scrollbars", "--no-first-run", `--remote-debugging-port=${port}`, `--user-data-dir=${S}/${process.env.CDP_PROFILE ?? "edge_cdp"}`, `--window-size=${w},${h}`, "about:blank"], { stdio: "ignore" });
  let target; for (let i = 0; i < 60 && !target; i++) { await sleep(250); try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page"); } catch { } }
  const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r));
  let id = 0; const wait = new Map(), errors = [], handlers = [];
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) { wait.get(d.id)?.(d); wait.delete(d.id); } else { if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); for (const f of handlers) f(d); } };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; wait.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send("Page.enable"); await send("Runtime.enable");
  // The stand-in plays an old day as "today": move the browser's date by whole days to the stand-in's day, so the
  // page and the stand-in agree on which day is today (the time of day stays real).
  if (process.env.STANDIN_SHIFT) try { // (only inside the stand-in suite: another test may run next to it)
    const mockNow = (await (await fetch("http://127.0.0.1:8790/ctl/stats")).json()).now;
    const shift = (Math.floor(mockNow / 86400000) - Math.floor(Date.now() / 86400000)) * 86400000;
    if (shift) await send("Page.addScriptToEvaluateOnNewDocument", { source: `(()=>{const S=${shift},D=Date;class X extends D{constructor(...a){a.length?super(...a):super(D.now()+S)}static now(){return D.now()+S}}window.Date=X;})()` });
  } catch { /* no stand-in running */ } await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  const ev = async (expr) => { const r = await send("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? JSON.stringify(r.result)); return r.result.result.value; };
  const shot = async (name) => { const r = await send("Page.captureScreenshot", { format: "png" }); fs.mkdirSync(S + "/shots", { recursive: true }); fs.writeFileSync(`${S}/shots/${name}.png`, Buffer.from(r.result.data, "base64")); return r.result.data; };
  const go = async (url, until = "!!window.orderflow?.candles && document.getElementById('overlay').classList.contains('hidden')") => { await send("Page.navigate", { url }); for (let i = 0; i < 160; i++) { await sleep(250); try { if (await ev(`return ${until}`)) break; } catch { } } await sleep(1500); };
  const key = async (k, code, vk) => { for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: k, code, windowsVirtualKeyCode: vk }); };
  const click = async (x, y) => { for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 }); };
  const wheel = (x, y, dy) => send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: dy });
  const drag = async (x0, y, x1) => { await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0, y }); await send("Input.dispatchMouseEvent", { type: "mousePressed", x: x0, y, button: "left", clickCount: 1 }); for (let i = 1; i <= 10; i++) { await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0 + ((x1 - x0) * i) / 10, y, button: "left", buttons: 1 }); await sleep(16); } await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x1, y, button: "left", clickCount: 1 }); };
  return { send, ev, shot, go, key, click, wheel, drag, errors, handlers, close: () => { try { send("Browser.close"); } catch { } setTimeout(() => proc.kill(), 1500); } };
}
