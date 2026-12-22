/**
 * Detached restart/shutdown helper for dsh-turnguard.
 *
 * Spawned by the Host half right before the application is torn down. It owns no
 * pipe back to the Host, so it survives that teardown: it ends the Desktop shell,
 * waits for both processes to disappear, relaunches the same executable, and
 * records every step in a plain log so a failed restart leaves evidence instead
 * of a silent dead window.
 *
 * Usage: node restart-helper.mjs '{"exe":"…","shellPid":1,"hostPid":2,"logPath":"…"}'
 * With DSH_RESTART_DRY_RUN=1 the helper performs every step except the kill and
 * the relaunch, which is how the wiring is tested without ending the session.
 */
import { spawn, execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { countCookies, clearCookies, COOKIE_DB_PATH, COOKIE_LIMIT, recordMeasurement } from './cookie-health.mjs';

const spec = JSON.parse(process.argv[2] ?? '{}');
const { exe, shellPid, hostPid, logPath, clearCookiesOnRestart } = spec;
const shutdown = spec.shutdown === true;
const dryRun = process.env.DSH_RESTART_DRY_RUN === '1';

/** Append one timestamped line; logging must never throw. */
function note(message) {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `[${new Date().toISOString()}] helper: ${message}\n`);
  } catch {
    // A dead log is not a reason to abort a restart.
  }
}

/** @returns whether a process is still alive. */
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** Wait for a PID to disappear, bounded by a deadline. */
async function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return !alive(pid);
}

/**
 * Terminate one process, cross-platform. On Windows `taskkill /F` is used with
 * no `/T`: a tree kill walks parent links that include this helper (its creator
 * is a descendant of the shell), so `/T` would kill the very process meant to
 * relaunch the app. On POSIX a plain SIGTERM then SIGKILL is enough. The Host
 * child notices the IPC disconnect and shuts itself down either way.
 * @returns a short description of what was done, for the log.
 */
function terminate(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return 'no-valid-pid';
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/F'], {
        windowsHide: true,
        timeout: 15_000,
        stdio: 'ignore',
      });
      return `taskkill requested for ${String(pid)}`;
    } catch (error) {
      note(`taskkill failed for ${String(pid)}: ${String(error)}`);
    }
  }
  // POSIX, or a Windows taskkill that failed: signal the PID directly.
  try {
    process.kill(pid, 'SIGTERM');
    return `SIGTERM sent to ${String(pid)}`;
  } catch (error) {
    note(`SIGTERM failed for ${String(pid)}: ${String(error)}`);
    try {
      process.kill(pid, 'SIGKILL');
      return `SIGKILL sent to ${String(pid)}`;
    } catch (killError) {
      return `signal failed for ${String(pid)}: ${String(killError)}`;
    }
  }
}

/** End the Desktop shell without taking down this detached helper. */
function endShell() {
  note(terminate(shellPid));
}

/** Relaunch the application executable, fully detached from this helper. */
function relaunch() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(exe, [], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    cwd: dirname(exe),
    env,
  });
  child.unref();
  return child.pid;
}

/**
 * Measure the cookie jar in the shutdown window, then clear it when the caller
 * asked for that (or when the level has reached the threshold and the operator
 * opted into automatic cleanup).
 *
 * This is the only moment the database is readable: Chromium holds an exclusive
 * handle on it for the whole session. Every step is logged and every failure is
 * contained — a cookie problem must never cost the restart.
 */
function measureAndMaybeClearCookies() {
  try {
    const measured = countCookies(COOKIE_DB_PATH);
    if (!measured.ok) {
      note(`cookie measure failed: ${String(measured.message)}`);
      return;
    }
    note(`cookie measured: total=${String(measured.total)} auth=${String(measured.auth)} limit=${String(COOKIE_LIMIT)}`);

    const wanted = clearCookiesOnRestart === true || measured.total >= COOKIE_LIMIT;
    if (!wanted) {
      recordMeasurement(measured);
      return;
    }

    // Keep a copy before emptying: the jar is the only record of this machine's
    // shell credentials, and a botched clear should never be unrecoverable.
    try {
      const stamp = new Date().toISOString().replaceAll(/[:.]/gu, '-');
      const backupDir = join(dirname(dirname(COOKIE_DB_PATH)), 'backups', `cookies-panel-${stamp}`);
      mkdirSync(backupDir, { recursive: true });
      copyFileSync(COOKIE_DB_PATH, join(backupDir, 'Cookies'));
      note(`cookie backup: ${backupDir}`);
    } catch (error) {
      note(`cookie backup failed (continuing): ${String(error)}`);
    }

    const cleared = clearCookies(COOKIE_DB_PATH);
    if (!cleared.ok) {
      note(`cookie clear failed: ${String(cleared.message)}`);
      recordMeasurement(measured);
      return;
    }
    note(`cookie cleared: removed=${String(cleared.removed)}`);
    recordMeasurement({ ok: true, total: 0, auth: 0 });
  } catch (error) {
    note(`cookie step crashed (continuing): ${String(error)}`);
  }
}

async function main() {
  if (typeof exe !== 'string' || exe === '') {
    note(`missing executable: ${JSON.stringify(spec)}`);
    return;
  }
  if (!Number.isInteger(shellPid) || shellPid <= 1) {
    note(`missing shell pid: ${JSON.stringify(spec)}`);
    return;
  }
  note(`started (dryRun=${String(dryRun)} shutdown=${String(shutdown)} shell=${String(shellPid)} host=${String(hostPid)})`);

  // The Host answers the HTTP request before this helper is spawned; let it flush.
  await new Promise((resolve) => setTimeout(resolve, 600));

  if (dryRun) {
    // Exercise the cookie step too, so the wiring is testable without ending the
    // session. The real run measures after the shell is gone; here the shell is
    // still up, so the measurement is expected to report a lock and is harmless.
    const probe = countCookies(COOKIE_DB_PATH);
    note(`dry run: cookie probe ${probe.ok ? `total=${String(probe.total)}` : `locked (${String(probe.message)})`}`);
    note('dry run: skipping taskkill and relaunch');
    return;
  }

  endShell();

  let shellGone = await waitForExit(shellPid, 20_000);
  note(`shell ${String(shellPid)} exited=${String(shellGone)}`);

  // The Host follows its shell through the IPC disconnect; give it room to shut
  // down cleanly so the single-instance lock is released before the relaunch.
  let hostGone = await waitForExit(hostPid, 20_000);
  note(`host ${String(hostPid)} exited=${String(hostGone)}`);

  // A relaunch while either process is still alive is worse than no relaunch:
  // the new instance cannot take the single-instance lock, so it quits itself
  // and the operator sees the app do nothing at all. Escalate once, then give
  // up loudly instead of starting a process that is doomed by design.
  if (!shellGone || !hostGone) {
    note('lock still held after 20s: escalating to a second kill round');
    if (!hostGone) note(`host escalation: ${terminate(hostPid)}`);
    if (!shellGone) endShell();
    shellGone = await waitForExit(shellPid, 10_000);
    hostGone = await waitForExit(hostPid, 10_000);
    note(`after escalation: shell exited=${String(shellGone)} host exited=${String(hostGone)}`);
    if (!shellGone) {
      note('aborting relaunch: the old shell never exited and still owns the single-instance lock');
      return;
    }
  }

  await new Promise((resolve) => setTimeout(resolve, 1_500));

  // A shutdown only ends processes: no cookie maintenance (nothing reopens to
  // read the measurement) and above all no relaunch.
  if (shutdown) {
    note('shutdown requested: skipping cookie maintenance and relaunch');
    return;
  }

  measureAndMaybeClearCookies();

  try {
    const pid = relaunch();
    note(`relaunched ${exe} as pid ${String(pid)}`);
  } catch (error) {
    note(`relaunch failed: ${String(error)}`);
    try {
      if (process.platform === 'win32') {
        spawn('cmd.exe', ['/c', 'start', '', exe], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          cwd: dirname(exe),
        }).unref();
        note('relaunch retried through cmd start');
      } else {
        spawn('sh', ['-c', 'exec "$@"', 'sh', exe], {
          detached: true,
          stdio: 'ignore',
          cwd: dirname(exe),
        }).unref();
        note('relaunch retried through sh');
      }
    } catch (fallbackError) {
      note(`relaunch fallback failed too: ${String(fallbackError)}`);
    }
  }
}

main().finally(() => {
  process.exit(0);
});
