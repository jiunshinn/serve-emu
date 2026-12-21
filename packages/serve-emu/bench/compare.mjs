// Run with Node and Playwright against a booted, disposable AVD.
// Install the Pulse APK on that AVD before running this script.
import { chromium } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const [apk, serial, image, emulatorPid] = process.argv.slice(2);
const rounds = Number(process.env.ROUNDS || 5);
const taps = Number(process.env.TAPS || 10);
if (!apk || !/^emulator-\d+$/.test(serial) || !image || !/^\d+$/.test(emulatorPid)
    || ![rounds, taps].every(n => Number.isInteger(n) && n > 0)) {
  throw new Error("Usage: node bench/compare.mjs pulse.apk emulator-SERIAL IMAGE QEMU_PID");
}
const run = (bin, ...args) => execFileSync(bin, args, { encoding: "utf8", timeout: 30000 }).trim();
const adb = (...args) => run("adb", "-s", serial, "shell", ...args);
const pkg = "dev.serveemu.bench";
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const browser = await chromium.launch();
const results = [];

function runtimeRssMiB(proc, simulator) {
  // Sum RSS of processes inside this run's container. Exclude Docker itself.
  if (!simulator) return Number(run("ps", "-p", emulatorPid, "-o", "rss=")) / 1024;
  const command = run("ps", "--ppid", String(proc.pid), "-o", "args=");
  const name = command.match(/--name (serve-emu-[0-9a-f]+)/)?.[1];
  if (!name) throw new Error("Cannot identify the benchmark container");
  const rows = run("docker", "top", name, "-eo", "pid,rss").split("\n").slice(1);
  return rows.reduce((sum, row) => sum + Number(row.trim().split(/\s+/)[1]), 0) / 1024;
}

async function measure(backend) {
  const simulator = backend === "apksim";
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const args = simulator ? ["--apk", resolve(apk), "--apksim-image", image] : ["--serial", serial, "--max-size", "0"];
  if (!simulator) adb("am", "force-stop", pkg);
  const start = performance.now();
  if (!simulator) adb("am", "start", "-n", pkg + "/.Pulse");
  const proc = spawn("bun", [cli, "--port", "0", "--backend", backend, ...args], {
    env: { ...process.env, SERVE_EMU_UPDATE_CHECK: "0" }, stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(proc, "exit");
  const timer = setTimeout(() => proc.kill(), 75000);
  try {
    let url;
    for await (const line of createInterface({ input: proc.stdout })) {
      url = line.match(/serve-emu → (http:\/\/\S+)/)?.[1];
      if (url) break;
    }
    if (!url) throw new Error("CLI exited before startup");
    const readyMs = performance.now() - start;
    await page.goto(url);
    await page.evaluate(() => {
      const sample = document.createElement("canvas");
      sample.width = sample.height = 1;
      const ctx = sample.getContext("2d", { willReadFrequently: true });
      window.colorMatches = (green) => {
        const source = document.querySelector("canvas");
        if (!source?.width) return false;
        ctx.drawImage(source, Math.floor(source.width / 2), Math.floor(source.height / 2), 1, 1, 0, 0, 1, 1);
        const [r,g] = ctx.getImageData(0,0,1,1).data;
        window.lastPixel = [r,g,source.width,source.height];
        return green ? g > 200 && r < 60 : r > 200 && g < 60;
      };
      document.addEventListener("pointerdown", () => { window.press = performance.now(); }, true);
    });
    await page.waitForFunction(() => window.colorMatches(false), null, { timeout: 15000 });
    const firstRedMs = performance.now() - start;
    const health = await (await page.request.get(new URL("/health", url).href)).json();
    await sleep(500);
    const rssMiB = runtimeRssMiB(proc, simulator);
    const pressMs = [];
    for (let i = 0; i < taps; i++) {
      const box = await page.locator("canvas").first().boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      const elapsed = await page.waitForFunction(green =>
        window.colorMatches(green) && performance.now() - window.press,
        i % 2 === 0, { timeout: 3000 });
      pressMs.push(await elapsed.jsonValue());
      await sleep(120);
    }
    return { backend, size: health.size, readyMs, firstRedMs, rssMiB, pressMs };
  } catch (err) {
    console.error(await page.evaluate(() => window.lastPixel));
    console.error((await page.locator("body").innerText()).slice(0, 220));
    throw err;
  } finally {
    clearTimeout(timer);
    await page.close();
    proc.kill();
    await exited;
    if (!simulator) adb("am", "force-stop", pkg);
  }
}

function quantile(values, q) {
  return values.toSorted((a,b) => a-b)[Math.ceil(values.length * q) - 1];
}
try {
  for (let i = 0; i < rounds; i++) {
    for (const name of i % 2 ? ["apksim","scrcpy"] : ["scrcpy","apksim"]) {
      const result = await measure(name);
      results.push(result);
      console.log(JSON.stringify(result));
    }
  }
  for (const backend of ["scrcpy","apksim"]) {
    const rows = results.filter(r => r.backend === backend);
    const presses = rows.flatMap(r => r.pressMs);
    console.log(JSON.stringify({ backend, rounds, taps, browser: browser.version(),
      medianReadyMs: quantile(rows.map(r => r.readyMs), .5),
      medianFirstRedMs: quantile(rows.map(r => r.firstRedMs), .5),
      medianRssMiB: quantile(rows.map(r => r.rssMiB), .5),
      medianPressMs: quantile(presses, .5), p95PressMs: quantile(presses, .95) }));
  }
} finally {
  await browser.close();
}
