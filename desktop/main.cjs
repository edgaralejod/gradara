// SPDX-License-Identifier: Apache-2.0
// Gradara desktop shell: starts the bundled local service on a private loopback
// port, shows the workbench, and stops the service when the app quits.
// No telemetry. The only network requests the shell itself makes are update
// checks against GitHub Releases (disable with GRADARA_DISABLE_UPDATES=1).
'use strict';

const { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, net: electronNet, shell, session } = require('electron');
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { overran, clampPercent } = require('./update-guard.cjs');
const layers = require('./layers.cjs');

const DEV = !app.isPackaged;
const REPO = path.resolve(__dirname, '..');
const RESOURCES = DEV ? REPO : process.resourcesPath;
const PRIVACY_URL = 'https://gradara.app/privacy';
const ISSUES_URL = 'https://github.com/edgaralejod/gradara/issues';
const IMPROVE_URL = 'https://github.com/edgaralejod/gradara/issues/new?template=improve-gradara.yml';
// Installer tests set this to a file path: the app checks itself once the
// workbench loads, writes a JSON report there, and quits (no dialogs).
const SELF_TEST_REPORT = process.env.GRADARA_SELF_TEST_REPORT || '';
const SELF_TEST_SIMULATE = !!SELF_TEST_REPORT && process.env.GRADARA_SELF_TEST_SIMULATE === '1';

let backend = null;
let port = 0;
let mainWindow = null;
let quitting = false;
// True once the workbench has loaded; startup failures are reported by launch().
let serviceReady = false;
// The personal-feature layer the running service and workbench come from, if any,
// and why layers were switched off at this launch (shown in Settings).
let runningLayer = null;
let layerNotice = '';
let layerNoticeShown = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

function dataDir() {
  return path.join(app.getPath('userData'), 'data');
}

function logDir() {
  return path.join(app.getPath('userData'), 'logs');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port: chosen } = server.address();
      server.close(() => resolve(chosen));
    });
  });
}

function openLog() {
  fs.mkdirSync(logDir(), { recursive: true });
  const file = path.join(logDir(), 'service.log');
  try {
    if (fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, `${file}.1`);
  } catch {
    /* first run */
  }
  return fs.openSync(file, 'a');
}

function backendCommand() {
  if (DEV) {
    const python = process.platform === 'win32'
      ? path.join(REPO, '.venv', 'Scripts', 'python.exe')
      : path.join(REPO, '.venv', 'bin', 'python');
    return { command: python, args: [path.join(REPO, 'packaging', 'backend_entry.py'), '--port', String(port)], cwd: REPO };
  }
  const exe = process.platform === 'win32' ? 'gradara-backend.exe' : 'gradara-backend';
  const dir = path.join(RESOURCES, 'backend');
  return { command: path.join(dir, exe), args: ['--port', String(port)], cwd: dir };
}

function layerRoot() {
  return layers.rootOf(app.getPath('userData'));
}

function startBackend(layer = null) {
  const { command, args, cwd } = backendCommand();
  const log = openLog();
  runningLayer = layer;
  const env = {
    ...process.env,
    GRADARA_DATA_DIR: dataDir(),
    GRADARA_LOG_DIR: logDir(),
    GRADARA_PORT: String(port),
    GRADARA_VERSION: app.getVersion(),
    GRADARA_STATIC_DIR: DEV ? path.join(REPO, 'dist-desktop', 'web') : path.join(RESOURCES, 'web'),
    GRADARA_RESOURCES: DEV ? REPO : path.join(RESOURCES, 'app-resources'),
    PYTHONUNBUFFERED: '1',
  };
  if (layer) {
    // The layer's complete service package and workbench replace the shipped ones (see layers.cjs).
    env.GRADARA_LAYER_DIR = layer.dir;
    env.GRADARA_STATIC_DIR = path.join(layer.dir, 'web');
  } else {
    delete env.GRADARA_LAYER_DIR;
  }
  backend = spawn(command, args, {
    cwd,
    env,
    stdio: ['ignore', log, log],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  const child = backend;
  let ended = false;
  const onEnded = (detail) => {
    if (ended) return;
    ended = true;
    try {
      fs.closeSync(log);
    } catch {
      /* already closed */
    }
    if (backend === child) backend = null;
    if (quitting) return;
    if (SELF_TEST_REPORT) {
      void finishSelfTest({ ok: false, error: `The service stopped: ${detail}.` });
      return;
    }
    if (!serviceReady) return;
    const choice = dialog.showMessageBoxSync({
      type: 'error',
      message: 'The Gradara service stopped unexpectedly.',
      detail: `${detail}. Your saved models are safe. The service log may explain what happened.`,
      buttons: ['Restart', 'Open logs', 'Quit'],
      defaultId: 0,
    });
    if (choice === 0) restart();
    else if (choice === 1) {
      void shell.openPath(logDir());
      app.quit();
    } else app.quit();
  };
  // 'error' fires instead of 'exit' when the service cannot be started at all
  // (missing file, blocked by security software, no execute permission).
  child.on('error', (error) => onEnded(`It could not be started (${error.code || error.message})`));
  child.on('exit', (code, signal) => onEnded(signal ? `Stopped by ${signal}` : `Exit code ${code}`));
}

function stopBackend() {
  if (!backend || backend.exitCode !== null) return Promise.resolve();
  const pid = backend.pid;
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    });
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    backend.kill('SIGTERM');
  }
  return Promise.resolve();
}

function waitForService(timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const request = http.get({ host: '127.0.0.1', port, path: '/api/ai', timeout: 2000 }, (response) => {
        response.resume();
        if (response.statusCode === 200) resolve();
        else retry();
      });
      request.on('error', retry);
      request.on('timeout', () => {
        request.destroy();
        retry();
      });
    };
    const retry = () => {
      if (!backend) reject(new Error('The service exited during startup.'));
      else if (Date.now() > deadline) reject(new Error('The service did not start in time.'));
      else setTimeout(attempt, 300);
    };
    attempt();
  });
}

const SPLASH = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><head><meta charset="utf-8">
<style>html,body{margin:0;height:100%;display:grid;place-items:center;background:#f3f6f8;color:#304757;
font:13px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}div{text-align:center}b{display:block;font-size:22px;
color:#1d3342;margin-bottom:6px}@media(prefers-color-scheme:dark){html,body{background:#161b21;color:#9fb0bf}b{color:#e8eef3}}</style>
</head><body><div><b>Gradara</b>Starting the local workspace…</div></body></html>`)}`;

function isLocal(url) {
  if (!port) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && Number(parsed.port) === port;
  } catch {
    return false;
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'Gradara',
    backgroundColor: '#f3f6f8',
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // Exposes update status and two update actions to the workbench, nothing else.
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  if (SELF_TEST_REPORT) {
    mainWindow.webContents.on('console-message', (details) => {
      if (details.level === 'error') selfTest.consoleErrors.push(String(details.message).slice(0, 500));
    });
  }
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !isLocal(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isLocal(url) && url !== SPLASH) {
      event.preventDefault();
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    }
  });
  mainWindow.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  return mainWindow;
}

/** The layer to start with this launch, or null; records why layers are off when they are. */
function chooseLayer() {
  if (DEV || SELF_TEST_REPORT) return null;
  const plan = layers.launchPlan(layers.readState(layerRoot()), app.getVersion());
  if (plan.notice) layerNotice = plan.notice;
  return plan.layer;
}

/**
 * A layer must never leave the app worse than it found it: when the layered
 * service does not start, does not report the layer, or the layered workbench
 * does not render, the layer is marked faulty and the shipped code starts instead.
 */
async function checkLayer(window, layer) {
  const health = await serviceRequest('GET', '/api/health', undefined, 30000);
  if (health?.layer?.id !== layer.id) throw new Error('The service did not report the layer it was started with.');
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const rendered = await window.webContents
      .executeJavaScript("(() => { const r = document.getElementById('root'); return !!r && r.childElementCount > 0; })()")
      .catch(() => false);
    if (rendered) return;
    await sleep(500);
  }
  throw new Error('The workbench did not appear within 30 seconds.');
}

function markFaulty(layer, reason) {
  const root = layerRoot();
  const state = layers.readState(root);
  layers.writeState(root, { ...state, faulty: { id: layer.id, reason: String(reason).slice(0, 300), at: new Date().toISOString() } });
  layerNotice = `Your personal features were switched off because they did not start: ${String(reason).slice(0, 200)} Gradara is running without them.`;
}

async function launch(useLayers = true) {
  const window = mainWindow || createWindow();
  window.loadURL(SPLASH);
  window.show();
  serviceReady = false;
  port = await freePort();
  const layer = useLayers ? chooseLayer() : null;
  startBackend(layer);
  try {
    await waitForService(layer ? 60000 : 90000);
    await window.loadURL(`http://127.0.0.1:${port}/`);
    if (layer) await checkLayer(window, layer);
    serviceReady = true;
    if (layerNotice && !layerNoticeShown && !SELF_TEST_REPORT) {
      layerNoticeShown = true;
      void dialog.showMessageBox(window, { type: 'warning', message: 'Personal features are switched off', detail: layerNotice });
    }
    if (SELF_TEST_REPORT) void runSelfTest(window);
  } catch (error) {
    if (layer && !quitting) {
      // Fall back to the shipped code; the base is always on disk.
      markFaulty(layer, error.message);
      await stopBackend();
      await sleep(500);
      return launch(false);
    }
    if (quitting) return;
    if (SELF_TEST_REPORT) return void finishSelfTest({ ok: false, error: error.message });
    const choice = dialog.showMessageBoxSync(window, {
      type: 'error',
      message: 'Gradara could not start its local service.',
      detail: `${error.message} The service log in the logs folder has details.`,
      buttons: ['Open logs', 'Quit'],
    });
    if (choice === 0) void shell.openPath(logDir());
    app.quit();
  }
}

function serviceRequest(method, route, body, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const request = http.request({
      host: '127.0.0.1',
      port,
      path: route,
      method,
      timeout,
      headers: {
        'X-Gradara-Client': 'self-test',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
      },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (response.statusCode !== 200) reject(new Error(`${method} ${route}: HTTP ${response.statusCode}`));
        else {
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(new Error(`${method} ${route}: not JSON`));
          }
        }
      });
    });
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error(`${method} ${route}: timed out`)));
    if (payload) request.write(payload);
    request.end();
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const selfTest = { consoleErrors: [], finished: false };

async function runSelfTest(window) {
  const checks = {};
  try {
    const ai = await serviceRequest('GET', '/api/ai');
    checks.aiProvider = ai.provider ?? null;
    // The first engine check can start the macOS engine VM.
    const engine = await serviceRequest('GET', '/api/engine', undefined, 300000);
    checks.engine = engine.backend ?? null;
    checks.engineLabel = engine.label ?? null;
    const created = await serviceRequest('POST', '/api/models', { name: 'Installer self-test', template: 'dc' });
    checks.modelBlocks = created.project?.blocks?.length ?? 0;
    if (!checks.modelBlocks) throw new Error('Creating a model from the DC template returned no blocks.');
    if (SELF_TEST_SIMULATE) await selfTestSimulation(engine, created.project, checks);
    const deadline = Date.now() + 60000;
    let rendered = false;
    while (!rendered && Date.now() < deadline) {
      rendered = await window.webContents.executeJavaScript(
        "(() => { const root = document.getElementById('root'); return !!root && root.childElementCount > 0 && document.body.innerText.trim().length > 40; })()",
      );
      if (!rendered) await sleep(500);
    }
    checks.workbenchRendered = rendered;
    if (!rendered) throw new Error('The workbench did not render within 60 seconds.');
    // The preload bridge must reach the page; self-test builds report updates as disabled.
    checks.updateBridge = await window.webContents.executeJavaScript(
      "(async () => { const u = window.gradaraDesktop && window.gradaraDesktop.updates; if (!u) return 'missing'; const s = await u.getState(); return s ? s.status : 'no state'; })()",
    );
    if (checks.updateBridge !== 'disabled') {
      throw new Error(`The update bridge is not working (got ${checks.updateBridge}).`);
    }
    await finishSelfTest({ ok: true, checks });
  } catch (error) {
    await finishSelfTest({ ok: false, checks, error: error.message });
  }
}

// Installer tests with GRADARA_SELF_TEST_SIMULATE=1: the built-in engine must be
// ready without setup, simulate the DC motor, and compile and verify its controller's C.
async function selfTestSimulation(engine, project, checks) {
  checks.engineReady = !!engine.ready;
  if (!engine.ready) throw new Error(`The simulation engine is not ready: ${engine.label}. ${engine.detail || ''}`.trim());
  const started = Date.now();
  const job = await serviceRequest('POST', '/api/runs', project);
  let state = job;
  while (!['complete', 'failed', 'cancelled'].includes(state.status)) {
    if (Date.now() - started > 600000) throw new Error('The simulation did not finish within 10 minutes.');
    await sleep(1000);
    state = await serviceRequest('GET', `/api/jobs/${job.id}`);
  }
  if (state.status !== 'complete') throw new Error(`The simulation ${state.status}: ${state.error || 'no detail'}`);
  const result = state.result;
  const finals = Object.fromEntries((result.series || []).map((s) => [s.name, s.values[s.values.length - 1]]));
  checks.simulation = {
    seconds: Math.round((Date.now() - started) / 100) / 10,
    engine: result.engine,
    samples: result.samples,
    series: (result.series || []).length,
    finalValues: finals,
  };
  if (!result.samples || !checks.simulation.series) throw new Error('The simulation returned no results.');
  if (!Object.values(finals).every((v) => Number.isFinite(v))) throw new Error('The simulation returned non-finite values.');
  const verify = await serviceRequest('POST', '/api/codegen/verify', { project, blockIds: ['controller'], runId: result.id }, 300000);
  checks.codeVerify = { ok: !!verify.ok, message: verify.message || verify.error || null };
  if (!verify.ok) throw new Error(`Generated C did not compile or match the run: ${JSON.stringify(verify).slice(0, 800)}`);
}

async function finishSelfTest(result) {
  if (selfTest.finished) return;
  selfTest.finished = true;
  const report = {
    ...result,
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    executable: process.execPath,
    resources: RESOURCES,
    userData: app.getPath('userData'),
    backendPid: backend?.pid ?? null,
    consoleErrors: selfTest.consoleErrors.slice(0, 20),
  };
  quitting = true;
  await stopBackend();
  try {
    fs.writeFileSync(SELF_TEST_REPORT, JSON.stringify(report, null, 2));
  } catch (error) {
    process.stderr.write(`Could not write the self-test report: ${error.message}\n`);
  }
  app.exit(report.ok ? 0 : 1);
}

function restart() {
  void stopBackend();
  setTimeout(() => void launch(), 500);
}

// ------------------------------------------------------------------ personal features

const BUILT_IN_KEYS = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'layer-keys.json'), 'utf8'));
  } catch {
    return [];
  }
})();

/** Keys the user chose to trust for another workshop repository (Settings → Personal features). */
function userKeys() {
  try {
    const keys = JSON.parse(fs.readFileSync(path.join(layerRoot(), 'keys.json'), 'utf8'));
    return Array.isArray(keys) ? keys : [];
  } catch {
    return [];
  }
}

function layerSnapshot() {
  const state = layers.readState(layerRoot());
  return {
    available: !DEV,
    version: app.getVersion(),
    running: runningLayer ? { id: runningLayer.id, features: runningLayer.features } : null,
    state,
    notice: layerNotice,
    trusted: [...BUILT_IN_KEYS, ...userKeys()].map((k) => ({ id: k.id, repository: k.repository })),
  };
}

const RELEASE_ASSET = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/download\/[\w.%+-]+\/[\w.%+-]+$/;

async function download(url, limit) {
  const response = await electronNet.fetch(url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`Download failed (${response.status}).`);
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length > limit) throw new Error('The download is too large.');
  return data;
}

async function installLayer({ repository, archiveUrl, signatureUrl }) {
  for (const url of [archiveUrl, signatureUrl]) {
    const match = RELEASE_ASSET.exec(String(url || ''));
    if (!match || match[1].toLowerCase() !== String(repository || '').toLowerCase()) {
      throw new Error('Layers install only from release assets of the chosen workshop repository.');
    }
  }
  const archive = await download(archiveUrl, 300 * 1024 * 1024);
  const signature = (await download(signatureUrl, 4096)).toString('utf8');
  const root = layerRoot();
  const active = layers.install({
    archive,
    signature,
    keys: [...BUILT_IN_KEYS, ...userKeys()],
    repository,
    version: app.getVersion(),
    root,
  });
  layers.prune(root, layers.readState(root));
  layerNotice = '';
  return active;
}

async function trustKey({ repository, publicKey }) {
  const crypto = require('node:crypto');
  let key;
  try {
    key = crypto.createPublicKey(String(publicKey));
  } catch {
    throw new Error('That is not a public key in PEM format.');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Workshop keys are Ed25519 public keys.');
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(repository || ''))) throw new Error('Name the repository as owner/name.');
  const { response } = await dialog.showMessageBox(mainWindow ?? undefined, {
    type: 'warning',
    buttons: ['Trust this key', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: `Run personal features signed for ${repository}?`,
    detail:
      'Code signed with this key will run on this computer with your permissions, like Gradara itself. Trust it only if you control that repository or trust whoever does.',
  });
  if (response !== 0) return false;
  const pem = key.export({ type: 'spki', format: 'pem' });
  const keys = userKeys().filter((k) => k.repository !== repository);
  keys.push({ id: `user-${repository}`, repository, publicKey: pem });
  fs.mkdirSync(layerRoot(), { recursive: true });
  fs.writeFileSync(path.join(layerRoot(), 'keys.json'), JSON.stringify(keys, null, 2));
  return true;
}

/**
 * Help → Copy Diagnostic Info: what a useful bug report needs (versions, OS, engine
 * status, the end of the service log), with the home folder replaced by "~". No
 * model content is included; the user pastes it where they choose.
 */
async function copyDiagnostics() {
  const lines = [
    `Gradara ${app.getVersion()} (Electron ${process.versions.electron})`,
    `${os.type()} ${os.release()} ${process.arch}`,
  ];
  try {
    const engine = await serviceRequest('GET', '/api/engine');
    lines.push(`Engine: ${engine.backend ?? 'unknown'} (${engine.preference ?? 'auto'}) · ${engine.ready ? 'ready' : 'not ready'} · ${engine.label ?? ''}`);
  } catch (error) {
    lines.push(`Engine: status unavailable (${error.message})`);
  }
  try {
    const log = fs.readFileSync(path.join(logDir(), 'service.log'), 'utf8').split(/\r?\n/).slice(-60);
    lines.push('', 'Last lines of service.log:', ...log);
  } catch {
    lines.push('', 'No service log yet.');
  }
  const text = lines.join('\n').split(os.homedir()).join('~');
  clipboard.writeText(text);
  const { response } = await dialog.showMessageBox({
    type: 'info',
    buttons: ['Report an Issue', 'Close'],
    defaultId: 0,
    cancelId: 1,
    message: 'Diagnostic info copied',
    detail: 'Versions, engine status, and the end of the service log are on the clipboard. Paste them into your bug report. They contain no model content.',
  });
  if (response === 0) void shell.openExternal(ISSUES_URL);
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        // The workbench opens its Print dialog on this event (Ctrl/Cmd+P in a browser does the same).
        {
          label: 'Print…',
          accelerator: 'CmdOrCtrl+P',
          click: () =>
            void mainWindow?.webContents.executeJavaScript("window.dispatchEvent(new Event('gradara:print'))"),
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        // Panel widths and the dock live in the workbench; it listens for this event.
        {
          label: 'Reset Layout',
          click: () =>
            void mainWindow?.webContents.executeJavaScript(
              "window.dispatchEvent(new Event('gradara:reset-layout'))",
            ),
        },
        { role: 'togglefullscreen' },
        ...(DEV ? [{ role: 'toggleDevTools' }] : []),
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        { label: 'Open Data Folder', click: () => void shell.openPath(dataDir()) },
        { label: 'Open Logs Folder', click: () => void shell.openPath(logDir()) },
        { label: 'Restart Local Service', click: () => restart() },
        ...(UPDATES_ENABLED ? [{ label: 'Check for Updates', click: () => void checkNow() }] : []),
        { type: 'separator' },
        { label: 'Privacy', click: () => void shell.openExternal(PRIVACY_URL) },
        { label: 'Report an Issue', click: () => void shell.openExternal(ISSUES_URL) },
        { label: 'Improve Gradara…', click: () => void shell.openExternal(IMPROVE_URL) },
        { label: 'Copy Diagnostic Info', click: () => void copyDiagnostics() },
        { label: 'Third-Party Licenses', click: () => void shell.openPath(path.join(RESOURCES, DEV ? 'THIRD_PARTY_NOTICES.md' : path.join('legal', 'THIRD_PARTY_LICENSES.txt'))) },
        ...(isMac ? [] : [{ role: 'about' }]),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ------------------------------------------------------------------ updates
// Like the Claude and ChatGPT desktop apps: check at launch and every few hours,
// download in the background, show "Restart to update" in the workbench, and
// install on restart or on the next quit. The .deb package cannot replace itself
// without a password prompt, so it only reports that a new version exists.
const UPDATES_ENABLED = !DEV && !SELF_TEST_REPORT && process.env.GRADARA_DISABLE_UPDATES !== '1';
const MANUAL_UPDATES = process.platform === 'linux' && !process.env.APPIMAGE;
const DOWNLOAD_PAGE = 'https://gradara.app/#download';
const updateState = {
  status: UPDATES_ENABLED ? 'idle' : 'disabled',
  currentVersion: app.getVersion(),
  version: null,
  percent: 0,
  checkedAt: null,
  error: '',
};
let updater = null;
// The token of the current check, so a download can be cancelled, and whether this run has
// already switched to whole-file downloads (see update-guard.cjs).
let downloadToken = null;
let wholeFileOnly = false;
let restartWhole = false;

function publishUpdate(patch) {
  Object.assign(updateState, patch);
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('gradara:update', { ...updateState });
  }
}

function checkNow() {
  if (!updater || updateState.status === 'downloading' || updateState.status === 'ready') return Promise.resolve();
  return updater.checkForUpdates().then(
    (result) => {
      downloadToken = result?.cancellationToken ?? null;
    },
    (error) => publishUpdate({ status: 'error', error: String(error?.message || error).slice(0, 200) }),
  );
}

function setUpUpdates() {
  if (!UPDATES_ENABLED) return;
  try {
    ({ autoUpdater: updater } = require('electron-updater'));
  } catch {
    publishUpdate({ status: 'disabled' });
    return;
  }
  updater.autoDownload = !MANUAL_UPDATES;
  updater.autoInstallOnAppQuit = true;
  updater.on('checking-for-update', () => publishUpdate({ status: 'checking', error: '' }));
  updater.on('update-not-available', () => publishUpdate({ status: 'current', checkedAt: Date.now() }));
  updater.on('update-available', (info) =>
    publishUpdate({ status: MANUAL_UPDATES ? 'manual' : 'downloading', version: info.version, percent: 0, checkedAt: Date.now() }),
  );
  updater.on('download-progress', (progress) => {
    if (!wholeFileOnly && overran(progress)) {
      // The network answers Range requests with whole files. Start over without them.
      wholeFileOnly = true;
      restartWhole = true;
      updater.disableDifferentialDownload = true;
      publishUpdate({ status: 'downloading', percent: 0 });
      downloadToken?.cancel();
      return;
    }
    if (restartWhole) return;
    publishUpdate({ status: 'downloading', percent: clampPercent(progress.percent) });
  });
  updater.on('update-cancelled', () => {
    if (!restartWhole) return;
    restartWhole = false;
    void updater.downloadUpdate().catch(() => undefined);
  });
  updater.on('update-downloaded', (info) => publishUpdate({ status: 'ready', version: info.version, percent: 100 }));
  updater.on('error', (error) => publishUpdate({ status: 'error', error: String(error?.message || error).slice(0, 200) }));
  setTimeout(() => void checkNow(), 10000).unref();
  setInterval(() => void checkNow(), 4 * 60 * 60 * 1000).unref();
}

// Only the workbench served by our own service may call these.
const trusted = (event) => isLocal(event.senderFrame?.url || '');
// Print → Save PDF: the page shows only its print layout under print media, so the
// window's own printToPDF is the document. The user picks the file first.
const MM_INCH = 10 / 25.4;
ipcMain.handle('gradara:print:pdf', async (event, request) => {
  if (!trusted(event)) return null;
  const pageSize = request && request.paper === 'a4' ? 'A4' : 'Letter';
  const name = String((request && request.name) || 'model').replace(/[^A-Za-z0-9._ -]+/g, '-').slice(0, 80) || 'model';
  const owner = BrowserWindow.fromWebContents(event.sender);
  const choice = await dialog.showSaveDialog(owner, {
    title: 'Save PDF',
    defaultPath: path.join(app.getPath('documents'), `${name}.pdf`),
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (choice.canceled || !choice.filePath) return { saved: false };
  const data = await event.sender.printToPDF({
    landscape: true,
    pageSize,
    printBackground: true,
    preferCSSPageSize: true,
    margins: { top: MM_INCH, bottom: MM_INCH, left: MM_INCH, right: MM_INCH },
  });
  await fs.promises.writeFile(choice.filePath, data);
  return { saved: true, file: path.basename(choice.filePath) };
});
ipcMain.handle('gradara:update:state', (event) => (trusted(event) ? { ...updateState } : null));
ipcMain.handle('gradara:update:check', async (event) => {
  if (!trusted(event)) return null;
  await checkNow();
  return { ...updateState };
});
ipcMain.handle('gradara:update:install', async (event) => {
  if (!trusted(event)) return false;
  if (updateState.status === 'manual') {
    void shell.openExternal(DOWNLOAD_PAGE);
    return true;
  }
  if (updateState.status !== 'ready' || !updater) return false;
  quitting = true;
  await stopBackend();
  setImmediate(() => updater.quitAndInstall(false, true));
  return true;
});

ipcMain.handle('gradara:layers:state', (event) => (trusted(event) ? layerSnapshot() : null));
ipcMain.handle('gradara:layers:install', async (event, request) => {
  if (!trusted(event) || DEV) return { ok: false, error: 'Personal features are available in the installed app.' };
  try {
    return { ok: true, active: await installLayer(request || {}) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});
ipcMain.handle('gradara:layers:switch', (event, on) => {
  if (!trusted(event)) return null;
  const root = layerRoot();
  const state = layers.readState(root);
  // Switching back on also clears a faulty mark, so the layer gets another chance.
  layers.writeState(root, { ...state, off: !on, faulty: on ? null : state.faulty });
  return layerSnapshot();
});
ipcMain.handle('gradara:layers:remove', (event) => {
  if (!trusted(event)) return null;
  const root = layerRoot();
  layers.writeState(root, { active: null, off: false, faulty: null });
  layers.prune(root, { active: null });
  return layerSnapshot();
});
ipcMain.handle('gradara:layers:trust', async (event, request) => {
  if (!trusted(event)) return { ok: false };
  try {
    return { ok: await trustKey(request || {}) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});
ipcMain.handle('gradara:layers:restart', (event) => {
  if (!trusted(event)) return false;
  restart();
  return true;
});

void app.whenReady().then(() => {
  app.setAboutPanelOptions({
    applicationName: 'Gradara',
    applicationVersion: app.getVersion(),
    copyright: 'Copyright 2026 Edgar Duarte and the Gradara contributors. Apache-2.0. Published by Virtu Services LLC.',
    credits: 'Simulation by OpenModelica and the Modelica Standard Library. Gradara and its results are not certified for safety-critical use; verify results independently.',
    website: 'https://gradara.app/',
  });
  // The workbench needs no camera, microphone, location, or notifications.
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) =>
    permission === 'clipboard-sanitized-write' && isLocal(requestingOrigin),
  );
  buildMenu();
  if (SELF_TEST_REPORT) {
    // Watchdog: a hung start still produces a report instead of a stuck CI job.
    setTimeout(() => void finishSelfTest({ ok: false, error: 'Self-test timed out after 240 seconds.' }), 240000).unref();
  }
  void launch();
  setUpUpdates();
  app.on('activate', () => {
    if (!mainWindow && backend) {
      void createWindow().loadURL(`http://127.0.0.1:${port}/`);
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  quitting = true;
  void stopBackend();
});
