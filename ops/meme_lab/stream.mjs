// No credentials or order channels. Send batches in receipt order to a bounded Python reader.
import { readFileSync, statSync } from "node:fs";
import { spawn } from "node:child_process";

const viewPath = process.env.MEME_VIEW + "/view.json";
const out = process.env.RUNTIME_DIRECTORY + "/quant.json";
const worker = spawn("/usr/bin/python3", ["-B", "-m", "meme_lab.monitor"], {
  stdio: ["pipe", "inherit", "inherit"],
});
const started = Date.now();
let socket,
  universe = [],
  events = [],
  last = 0,
  retry = 0,
  failures = 0,
  sessions = 0,
  connected = false;
function fail(reason) {
  console.error(reason);
  worker.kill();
  process.exit(1);
}
worker.on("error", () => fail("Quant reader unavailable"));
worker.on("exit", () => fail("Quant reader exited"));
worker.stdin.on("error", () => fail("Broken quant pipe"));
function send(x) {
  if (worker.stdin.writableLength > 2 ** 20) fail("Quant reader backlog");
  worker.stdin.write(JSON.stringify(x) + "\n");
}
function disconnect(now) {
  if (!socket) return;
  const s = socket;
  socket = undefined;
  events = [];
  connected = false;
  send({ type: "gap", at: now });
  retry = now + Math.min(30000, 1000 * 2 ** Math.min(5, failures++));
  s.close();
}
function open(symbols, now) {
  last = now;
  universe = symbols;
  const s = new WebSocket("wss://public-socket.india.delta.exchange");
  socket = s;
  s.onopen = () => {
    if (socket !== s) return;
    s.send(
      JSON.stringify({
        type: "subscribe",
        payload: {
          channels: ["trades", "ob_l1"].map((name) => ({ name, symbols })),
        },
      }),
    );
  };
  s.onmessage = ({ data }) => {
    if (socket !== s) return;
    const at = Date.now();
    let m;
    try {
      m = JSON.parse(data);
    } catch {
      disconnect(at);
      return;
    }
    if (!["trades", "ob_l1"].includes(m?.type) || !symbols.includes(m.sy))
      return;
    if (!connected) {
      connected = true;
      sessions++;
      send({ type: "start", at, symbols, sessions });
    }
    if (at < last || events.length >= 12000 || data.length > 2048) {
      disconnect(at);
      return;
    }
    last = at;
    failures = 0;
    events.push([at, m]);
  };
  s.onerror = s.onclose = () => {
    if (socket === s) disconnect(Date.now());
  };
}
function tick() {
  const now = Date.now();
  let view;
  try {
    view = JSON.parse(readFileSync(viewPath, "utf8"));
  } catch {}
  const permitted =
    view?.desk === "meme" &&
    view.mode === "paper" &&
    view.version === 1 &&
    view.at <= now &&
    now - view.at <= 12000 &&
    Array.isArray(view.symbols) &&
    view.symbols.length > 0 &&
    view.symbols.length <= 200 &&
    view.symbols.every(
      (s) =>
        /^[A-Z0-9]{1,24}USD$/.test(s) &&
        !["SOLUSD", "ETHUSD", "BTCUSD"].includes(s),
    );
  const symbols = permitted ? [...new Set(view.symbols)].sort() : [];
  if (socket && (now - last > 12000 || symbols.join() !== universe.join()))
    disconnect(now);
  if (!socket && symbols.length && now >= retry) open(symbols, now);
  send({
    type: "tick",
    at: now,
    events,
    connected,
    source: permitted ? view.start : null,
  });
  events = [];
  if (now - started > 45000) {
    try {
      if (now - statSync(out).mtimeMs > 30000) fail("Quant snapshot stalled");
    } catch {
      fail("Quant snapshot missing");
    }
  }
}
tick();
setInterval(tick, 1000);
