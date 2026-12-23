// Public data only. Record one continuous session. Never bridge a disconnect.
import { readFileSync, createWriteStream } from "node:fs";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { markets } from "../../meme/scanners.ts";
const [catalog, dst, duration = "360"] = process.argv.slice(2);
const symbols = markets(JSON.parse(readFileSync(catalog)))
  .filter((a) => a.active)
  .map((a) => a.symbol)
  .concat("BTCUSD");
const seconds = Number(duration);
if (!symbols.length || !(seconds >= 15 && seconds <= 1800))
  throw Error("Invalid capture");
const zip = createGzip({ level: 1 });
const finished = pipeline(
  zip,
  createWriteStream(dst, { flags: "wx", mode: 0o600 }),
);
let n = 0,
  started = 0;
const socket = new WebSocket("wss://public-socket.india.delta.exchange");
const write = (data) => zip.write(JSON.stringify(data) + "\n");
const timer = setTimeout(() => socket.close(), seconds * 1000);
socket.onopen = () => {
  started = Date.now();
  write({ started, symbols });
  socket.send(
    JSON.stringify({
      type: "subscribe",
      payload: {
        channels: ["trades", "ob_l1"].map((name) => ({ name, symbols })),
      },
    }),
  );
};
const counts = {};
socket.onmessage = ({ data }) => {
  const at = Date.now(),
    msg = JSON.parse(data);
  if (!["trades", "ob_l1"].includes(msg.type)) return;
  if (!counts[msg.type]) console.log(msg);
  counts[msg.type] = (counts[msg.type] || 0) + 1;
  if (++n > 1500000 || (!write({ at, msg }) && zip.writableLength > 4000000))
    socket.close();
};
socket.onerror = () => {
  console.error("Public stream failed");
  process.exitCode = 1;
};
socket.onclose = () => {
  clearTimeout(timer);
  write({ ended: Date.now(), counts });
  zip.end();
  console.log(counts);
  if (!started || !counts.trades || !counts.ob_l1) process.exitCode = 1;
};
await finished;
