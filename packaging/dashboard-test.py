"""Drive the installed wrapper and offline updater on one controlling terminal."""
import fcntl
import os
from pathlib import Path
import pty
import select
import signal
import subprocess
import sys
import termios
import time
import tty

engine = Path(os.environ["FIXTURE_ENGINE"])
state = engine / "state"
identity = engine / "id"
calls = engine / "calls"
wrapper = sys.argv[1]
enter = b"\033[?1049h\033[?25l"


def dashboard():
    # Simulate the engine disappearing in raw mode without running TUI cleanup.
    current = identity.read_text().strip()
    tty.setraw(0, termios.TCSANOW)  # Do not flush input on behalf of the wrapper.
    os.write(1, enter + current.encode())
    while identity.read_text().strip() == current:
        try:
            if state.read_text().strip() != "running":
                break
        except FileNotFoundError:
            break
        if select.select([0], [], [], 0.05)[0]:
            key = os.read(0, 1)
            if key == b"q":
                return 0
            if key == b"\x03":
                return 130
            return 42
    return 137


if wrapper == "dashboard":
    sys.exit(dashboard())


def controlling_terminal():
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)


def test(case):
    state.write_text("running")
    identity.write_text("original")
    (engine / "image").write_text("kinetic-node:0.0.1")
    (engine / "awaits").unlink(missing_ok=True)
    calls.write_text("")
    unready = engine / "unready"
    unready.unlink(missing_ok=True)
    stall = engine / "stall"
    stall.unlink(missing_ok=True)
    if case == "foreground":
        state.unlink()
    handoff = Path.home() / ".local/share/kinetic" / ("dashboard-" + os.environ["KINETIC_CONTAINER"])
    handoff.unlink(missing_ok=True)
    if case == "stale":
        handoff.write_text("original 123 pending")
    master, slave = pty.openpty()
    saved = termios.tcgetattr(slave)
    output = bytearray()

    def expect(token, timeout=6):
        end = time.monotonic() + timeout
        while token not in output:
            ready, _, _ = select.select([master], [], [], max(0, end - time.monotonic()))
            assert ready, (case, token, output, calls.read_text())
            output.extend(os.read(master, 4096))

    proc = subprocess.Popen([wrapper], stdin=slave, stdout=slave, stderr=slave, preexec_fn=controlling_terminal)
    updater = None
    try:
        if case == "foreground":
            assert proc.wait(timeout=5) == 0
            log = calls.read_text()
            assert " first-run\n" in log and " start\n" in log and " --detach " not in log, log
            assert " kinetic dashboard" not in log
            return
        expect(enter + b"original")
        if case in ("quit", "ctrl-c", "exec", "stale"):
            if case == "stale":
                handoff.write_text("original 123 replacement")
            elif case in ("quit", "ctrl-c"):
                handoff.write_text("original fresh pending")
            key, code = {
                "quit": (b"q", 0), "ctrl-c": (b"\x03", 130),
                "exec": (b"x", 42), "stale": (b"x", 42),
            }[case]
            os.write(master, key)
        elif case == "down":
            subprocess.run([wrapper, "down"], check=True, timeout=5)
            code = 137
        elif case == "crash":
            identity.write_text("unrelated")
            code = 137
        elif case in ("failure", "interrupt", "timeout"):
            if case == "interrupt":
                stall.touch()
            else:
                unready.touch()
            env = dict(os.environ, KINETIC_UPDATER_RUNNING="1", FIXTURE_CHECK="1" if case == "failure" else "0")
            restart = subprocess.run([wrapper, "update", "--installed"], env=env, timeout=6)
            assert restart.returncode == (1 if case == "failure" else 0)
            expect(b"Waiting for the updated node")
            if case == "interrupt":
                deadline = time.monotonic() + 5
                while "replacement kinetic status --json" not in calls.read_text():
                    assert time.monotonic() < deadline
                    time.sleep(0.02)
                os.write(master, b"\x03")
                code = 130
            else:
                expect(b"failed to restart" if case == "failure" else b"Timed out", timeout=8)
                code = 1
        elif case == "success":
            updater = subprocess.Popen([wrapper, "updater"], start_new_session=True)
            expect(b"Waiting for the updated node")
            os.write(master, b"p\n+")
            expect(enter + b"replacement")
            os.write(master, b"q")
            code = 0
        assert proc.wait(timeout=5) == code, (case, output, proc.returncode)
        while select.select([master], [], [], 0)[0]:
            output.extend(os.read(master, 4096))
        assert saved == termios.tcgetattr(slave), case
        assert output.rfind(b"\033[?25h") > output.rfind(b"\033[?25l"), output
        assert output.rfind(b"\033[?1049l") > output.rfind(b"\033[?1049h"), output
        log = calls.read_text()
        assert log.count(" kinetic dashboard\n") == (2 if case == "success" else 1), log
        if case not in ("success", "failure", "interrupt", "timeout"):
            assert "docker run " not in log and "Waiting for" not in output.decode(), log
        if case == "timeout":
            assert log.count("replacement kinetic status --json") > 1, log
        if updater:
            assert "original kinetic dashboard" in log and "replacement kinetic dashboard" in log
            assert log.count(" --detach ") == 1 and "replacement kinetic status --json" in log
            assert log.index("await-update --now") < log.index("docker stop")
            state.unlink()
            assert updater.wait(timeout=4) == 0
    finally:
        for child in (proc, updater):
            if child and child.poll() is None:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
        os.close(master)
        os.close(slave)


# Compress the one-second polling ticks in the timeout case only.
for case in ("success", "quit", "ctrl-c", "exec", "crash", "stale", "down", "foreground", "failure", "interrupt", "timeout"):
    if case == "timeout":
        sleep = engine / "bin/sleep"
        sleep.write_text('#!/bin/sh\nexec /bin/sleep 0.03\n')
        sleep.chmod(0o755)
    test(case)
print("Dashboard PTY tests passed.")
