'use strict';

// The backend process this extension hosts. When liveSchematic.backendExecutable
// is set, the extension starts it on first use, one process per window, and
// replaces it when its file list or database changes: the backend binds both
// when it is constructed, so they cannot be switched in place.
//
// The port is the one the process reports on stdout (`Listening on
// 127.0.0.1:<port>`), so two windows never collide. Nothing here touches
// `vscode`: the spawn, the file check, the ready timeout and the reporter are
// injected, so every failure path is tested without a real binary.
//
// Readiness is one stdout line and nothing else. A spawn error, an exit before
// that line, or silence past the timeout is an error, never a wait: a mistyped
// file list or a missing binary would otherwise hang the preview.

const { spawn: spawnProcess } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const READY = /^Listening on 127\.0\.0\.1:(\d+)$/;

function createHost({ spawn = spawnProcess, exists = fs.existsSync, startupTimeoutMs = 15000, report = () => {}, log = () => {} } = {}) {
  // The process this window is using, with the promise of its base URL.
  let running = null;

  function stop() {
    const process_ = running;
    if (!process_) return;
    running = null;
    process_.stopped = true;
    // An in-flight load awaiting this process must not wait for a start that
    // will never finish: clearing `running` first keeps this reentrant.
    process_.cancel?.(new Error('The Live Schematic backend was restarted.'));
    process_.child.kill?.();
  }

  function start(settings, identity) {
    const { executable, filelist, database } = settings;
    // The v list's relative entries resolve against the process's working
    // directory, so the file list's own directory is where the backend runs.
    const child = spawn(executable, ['-f', filelist, database, '--port', '0'], { cwd: path.dirname(filelist) });
    const process_ = { identity, child, stderr: '', stopped: false };
    running = process_;
    let state = 'starting'; // starting -> ready | done
    let timer = null;

    const diagnostics = () => (process_.stderr.trim() ? `\n${process_.stderr.trim()}` : '');

    const ready = new Promise((resolve, reject) => {
      // Fails a start that is still pending; a later close of the same child is
      // then ignored, so one broken process is reported once.
      const finish = (error) => {
        if (state !== 'starting') return;
        state = 'done';
        clearTimeout(timer);
        if (running === process_) running = null;
        child.kill?.();
        reject(error);
      };
      timer = setTimeout(
        () => finish(new Error(`The Live Schematic backend did not report a listening port within ${startupTimeoutMs} ms.${diagnostics()}`)),
        startupTimeoutMs,
      );
      timer.unref?.();
      process_.cancel = finish;
      child.on('error', (error) => finish(new Error(`Could not start the Live Schematic backend at ${executable}: ${error.message}${diagnostics()}`)));
      child.on('close', (code, signal) => {
        const end = signal ? `signal ${signal}` : `code ${code}`;
        if (state === 'starting') return finish(new Error(`The Live Schematic backend exited before it was ready (${end}).${diagnostics()}`));
        // Ready and gone: the next load starts another one, and the user is told
        // why the panel stopped working.
        if (state === 'ready' && !process_.stopped) {
          state = 'done';
          if (running === process_) running = null;
          report(`The Live Schematic backend exited (${end}).${diagnostics()}`);
        }
      });
      let buffered = '';
      child.stdout?.on('data', (chunk) => {
        log('stdout', String(chunk));
        buffered += chunk;
        for (let newline = buffered.indexOf('\n'); newline !== -1; newline = buffered.indexOf('\n')) {
          const line = buffered.slice(0, newline).trim();
          buffered = buffered.slice(newline + 1);
          const match = READY.exec(line);
          if (!match || state !== 'starting') continue;
          state = 'ready';
          clearTimeout(timer);
          resolve(`http://127.0.0.1:${match[1]}`);
        }
      });
      child.stderr?.on('data', (chunk) => {
        const text = String(chunk);
        process_.stderr += text;
        log('stderr', text);
      });
    });
    process_.ready = ready;
    return ready;
  }

  // The base URL for these settings: the hosted process, started if it is not
  // running yet, or liveSchematic.backendUrl when nothing is hosted.
  async function url(settings) {
    if (!settings.executable) {
      stop();
      return settings.baseUrl;
    }
    const problem = problemOf(settings);
    if (problem) {
      stop();
      throw new Error(problem);
    }
    const identity = [settings.executable, settings.filelist, settings.database].join('\u0000');
    if (running && running.identity !== identity) stop();
    // Starting is synchronous up to the promise, so a second caller during
    // startup awaits the same process instead of spawning another.
    return running ? running.ready : start(settings, identity);
  }

  // What stops this configuration from starting a backend, if anything. A
  // missing file list is the user's mistake to see; SQLite creates the database
  // itself, so only its directory has to exist.
  function problemOf(settings) {
    if (!settings.filelist) return 'liveSchematic.filelist is not set. It is required when liveSchematic.backendExecutable is set.';
    if (!settings.database) return 'liveSchematic.database is not set. It is required when liveSchematic.backendExecutable is set.';
    if (!exists(settings.filelist)) return `liveSchematic.filelist does not exist: ${settings.filelist}`;
    const directory = path.dirname(settings.database);
    if (!exists(directory)) return `The directory of liveSchematic.database does not exist: ${directory}`;
    return null;
  }

  return { url, stop };
}

module.exports = { createHost };
