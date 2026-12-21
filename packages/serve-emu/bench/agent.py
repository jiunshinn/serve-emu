"""Benchmark the production inspection endpoints on a disposable AVD and apksim."""
import argparse
import base64
import hashlib
import http.client
import io
import json
import math
import os
import re
import statistics
import subprocess
import time
from contextlib import contextmanager
from pathlib import Path

from PIL import Image

CLI = Path(__file__).resolve().parents[1] / "src" / "cli.ts"
PACKAGE = "dev.serveemu.inbox"
SIZE = (822, 1782)
ACTIONS = ("Approve report", "Reopen report")
STATES = ("Weekly report pending", "Weekly report approved")
POLL_SECONDS = 0.1
COOLDOWN_SECONDS = 2.6
CLOCK = time.perf_counter


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def emit(**record):
    print(json.dumps(record), flush=True)


@contextmanager
def launch(backend, args):
    flags = (["--serial", args.serial, "--max-size", "0"] if backend == "scrcpy" else
             ["--apk", str(args.apk.resolve()), "--apksim-image", args.image])
    if backend == "scrcpy" and (args.fast_accessibility or args.fast_inspection):
        flags.append("--fast-inspection" if args.fast_inspection else "--fast-accessibility")
    proc = subprocess.Popen(
        ["bun", str(CLI), "--port", "0", "--backend", backend, *flags],
        stdout=subprocess.PIPE, text=True, env={**os.environ, "SERVE_EMU_UPDATE_CHECK": "0"})
    try:
        for line in proc.stdout:
            match = re.search(r"serve-emu → http://127\.0\.0\.1:(\d+)", line)
            if match:
                break
        else:
            raise RuntimeError(f"{backend} failed to start")
        client = Agent(backend, int(match[1]), backend == "scrcpy" and args.fast_inspection)
        if backend == "scrcpy" and not (args.fast_accessibility or args.fast_inspection):
            client.cooldown = 5.1  # The standard GET cache lasts five seconds.
        try:
            health = client.request("/health")
            require(health["status"] == "streaming" and health.get("backend", "scrcpy") == backend,
                    f"Unexpected {backend} session")
            require(health["size"] == dict(zip(("width", "height"), SIZE)), "Check the AVD size")
            yield client
        finally:
            client.http.close()
    finally:
        proc.terminate()
        proc.wait(timeout=20)


def matches_png(data, state):
    # Sample the status row, away from its text.
    with Image.open(io.BytesIO(data)) as image:
        require(image.format == "PNG" and image.size == SIZE, "Invalid screenshot dimensions")
        r, g, b = image.convert("RGB").getpixel((770, 1500))
        return g > r + 45 if state else r > g + 45


def matches_tree(tree, state):
    labels = [node["text"] for node in tree["nodes"] if node["packageName"] == PACKAGE]
    return STATES[state] in labels and ACTIONS[state] in labels and sum(bool(s) for s in labels) == 15


def check_tree(tree, state):
    require(matches_tree(tree, state),
            f"Unexpected task list for state {state}. Check the APK and dismiss system dialogs.")


class Agent:
    def __init__(self, backend, port, fast_screenshots):
        self.backend = backend
        self.fast_screenshots = fast_screenshots
        self.http = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
        self.last_read = 0
        self.cooldown = COOLDOWN_SECONDS
        self.last_capture = None
        self.state = 0

    def request(self, path, body=None):
        self.http.request("POST" if body else "GET", path, json.dumps(body) if body else None,
                          {"Content-Type": "application/json"} if body else {})
        response = self.http.getresponse()
        data = response.read()
        require(response.status == 200, f"{path}: HTTP {response.status} {data[:150]!r}")
        if self.fast_screenshots and path.startswith("/api/screenshot"):
            require(response.getheader("X-Serve-Emu-Screenshot") == "ui-automation",
                    "Screenshot used the standard fallback")
        return data if path == "/api/screenshot" else json.loads(data)

    def trial(self):
        # Avoid the GET cache for the first read. Keep production cache
        # behavior during the action and verification, including stale replies.
        time.sleep(max(0, self.last_read + self.cooldown - CLOCK()))
        # The other backend can run longer than the HTTP idle timeout.
        # Start each workflow with a new connection and reuse it within the trial.
        self.http.close()
        state = self.state
        start = CLOCK()
        before = self.request("/api/screenshot")
        shot_end = CLOCK()
        initial = self.request("/api/accessibility")
        tree_end = CLOCK()
        check_tree(initial, state)
        require(initial["capturedAt"] != self.last_capture, "Initial tree came from cache")
        selector = {"text": ACTIONS[state], "clickable": True, "enabled": True}
        result = self.request("/api/accessibility/tap", {"selector": selector})
        tap_end = CLOCK()
        require(result["status"] == "completed" and result["node"]["text"] == ACTIONS[state],
                "Incorrect selector tap")
        polls = 0
        stale = 0
        while True:
            tree = self.request("/api/accessibility")
            polls += 1
            # A fresh dump may overlap a UI update. Count the wait for both
            # the new label and the new status in the verification time.
            if matches_tree(tree, 1 - state):
                break
            stale += int(tree["capturedAt"] == initial["capturedAt"])
            require(CLOCK() - tap_end < 20, "Timed out verifying the tap")
            time.sleep(POLL_SECONDS)
        changed = CLOCK()
        # Android can publish the new tree before presenting the new frame.
        # Time through receipt of the correct PNG, including rejected frames
        # and their decode cost. Keep the final successful decode out of band.
        attempts = 0
        while True:
            after = self.request("/api/screenshot")
            end = CLOCK()
            attempts += 1
            if attempts == 1:
                first_end = end
            if matches_png(after, 1 - state):
                break
            require(end - changed < 5, "Timed out waiting for the new frame")

        # Two independent endpoint measurements outside the agent workflow.
        repeat_start = CLOCK()
        repeat = self.request("/api/accessibility")
        self.last_read = CLOCK()
        self.last_capture = repeat["capturedAt"]
        encoded = self.request("/api/screenshot?format=base64")
        encoded_end = CLOCK()
        check_tree(repeat, 1 - state)
        require(matches_png(before, state), "Unexpected initial frame")
        require(matches_png(base64.b64decode(encoded["data"], validate=True), 1 - state),
                "Unexpected base64 frame")
        self.state = 1 - state
        return {
            "backend": self.backend, "action": ACTIONS[state], "nodes": len(initial["nodes"]),
            "pngBytes": len(before), "polls": polls, "cachedPolls": stale,
            "pngAttempts": attempts, "firstAfterPngMs": (first_end - changed) * 1000,
            "tapReusedTree": result["capturedAt"] == initial["capturedAt"],
            "repeatReusedTree": repeat["capturedAt"] == tree["capturedAt"],
            "pngMs": (shot_end - start) * 1000, "freshTreeMs": (tree_end - shot_end) * 1000,
            "tapMs": (tap_end - tree_end) * 1000, "verifyMs": (changed - tap_end) * 1000,
            "afterPngMs": (end - changed) * 1000, "workflowMs": (end - start) * 1000,
            "repeatTreeMs": (self.last_read - repeat_start) * 1000,
            "base64Ms": (encoded_end - self.last_read) * 1000,
        }


def summarize(rows):
    for backend in ("scrcpy", "apksim"):
        trials = [row for row in rows if row["backend"] == backend]
        times = {}
        for key in trials[0]:
            if key.endswith("Ms"):
                values = sorted(t[key] for t in trials)
                times[key] = {"median": statistics.median(values), "p95": values[math.ceil(0.95 * len(values)) - 1]}
        emit(summary=backend, trials=len(trials), times=times)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    parser.add_argument("serial")
    parser.add_argument("image")
    parser.add_argument("--rounds", type=int, default=20)
    parser.add_argument("--fast-accessibility", action="store_true")
    parser.add_argument("--fast-inspection", action="store_true")
    parser.add_argument("--isolate", action="store_true",
                        help="Pause between all workflows, including switches between backends")
    args = parser.parse_args()
    require(re.fullmatch(r"emulator-\d+", args.serial) and args.rounds > 0, "Check serial and rounds")

    def adb(*cmd):
        return subprocess.check_output(["adb", "-s", args.serial, "shell", *cmd], timeout=30).decode().strip()

    apk_hash = hashlib.sha256(args.apk.read_bytes()).hexdigest()
    path = adb("pm", "path", PACKAGE).removeprefix("package:")
    require(re.fullmatch(r"/data/app/[\w.=~+/-]+/base\.apk", path), "Install the Inbox APK first")
    require(adb("sha256sum", path).split()[0] == apk_hash, "The AVD has a different APK")
    metadata = {}
    if args.isolate:
        metadata["betweenTrialsMs"] = COOLDOWN_SECONDS * 1000
    if args.fast_inspection:
        metadata["fastScreenshots"] = True
    if args.fast_accessibility or args.fast_inspection:
        reader = CLI.parents[1] / "vendor" / "tree-reader.dex"
        metadata["treeReaderSha256"] = hashlib.sha256(reader.read_bytes()).hexdigest()
    emit(apkSha256=apk_hash, image=args.image, size=SIZE, rounds=args.rounds,
         pollMs=POLL_SECONDS * 1000, **metadata)
    adb("am", "start", "-S", "-W", "-n", PACKAGE + "/.Inbox")
    rows = []
    try:
        with launch("scrcpy", args) as device, launch("apksim", args) as simulator:
            for index in range(args.rounds + 1):
                # Balance both action labels across the two launch orders.
                for agent in ((device, simulator) if index % 4 in (0, 1) else (simulator, device)):
                    # Give the previous app time to finish rendering, even on a
                    # backend switch. Keep this pause outside all measurements.
                    if args.isolate and (device.last_read or simulator.last_read):
                        time.sleep(COOLDOWN_SECONDS)
                    row = agent.trial()
                    if (args.fast_accessibility or args.fast_inspection) and agent is device:
                        require(not row["tapReusedTree"] and not row["repeatReusedTree"],
                                "Fast reader did not return fresh trees. Check for a fallback warning.")
                    emit(round=index, **row)
                    if index:
                        rows.append(row)
    finally:
        adb("am", "force-stop", PACKAGE)
    summarize(rows)


if __name__ == "__main__":
    main()
