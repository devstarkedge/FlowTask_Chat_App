const { installHuddleInvitations } = require('./huddleInvitations.cjs');
const { createIncomingCallWindow } = require('./incomingCallWindow.cjs');
const { installDisplayCapture } = require('./sourcePicker.cjs');
const { installWindowSecurity, createTrustedAppUrl } = require('./security.cjs');
const { openPeer, installNavigation } = require('./app-navigation.cjs');
const { installHuddlePopout } = require('./huddlePopout.cjs');
const { initUpdater } = require('./updater.cjs');
const { app, BrowserWindow, ipcMain, shell, session, Menu, Tray, nativeTheme, desktopCapturer, dialog, Notification, screen, clipboard, nativeImage, safeStorage, powerMonitor } = require('electron');
const fs = require('fs');
const path = require('path');
const isDev = !app.isPackaged;

function getNotificationIconPath() {
  const defaultDevIcon = path.join(__dirname, '../public/logo.png');
  if (isDev) return defaultDevIcon;
  try {
    const extractedPath = path.join(app.getPath('userData'), 'notification-icon.png');
    if (!fs.existsSync(extractedPath)) {
      const bundledPath = path.join(__dirname, '../dist/logo.png');
      if (fs.existsSync(bundledPath)) {
        fs.writeFileSync(extractedPath, fs.readFileSync(bundledPath));
      }
    }
    if (fs.existsSync(extractedPath)) return extractedPath;
  } catch (err) {
    console.error('[TaskChat] Failed to extract notification icon:', err);
  }
  return path.join(__dirname, '../dist/logo.png');
}

const isUnpackedPreview = app.isPackaged && process.platform === 'win32' &&
  path.basename(path.dirname(process.execPath)).toLowerCase() === 'win-unpacked';
// Explicit isolated profile for two-client calling checks. Normal launches
// keep their existing profile, single-instance lock and notification identity.
const callingTestProfile = process.argv.find(value=>value.startsWith('--calling-test-profile='))?.split('=')[1];
if(callingTestProfile && !/^[a-z0-9-]{1,40}$/.test(callingTestProfile)) {
  throw new Error('Invalid calling test profile');
}

if (isDev) {
  // Vite requires unsafe-eval for HMR. We disable the warning in dev mode.
  process.env['ELECTRON_DISABLE_SECURITY_WARNINGS'] = 'true';
  // Use a separate user data path for development so it doesn't mix with production builds
  app.setPath('userData', path.join(app.getPath('appData'), `${app.name}-dev`));
}
// An unpacked build must not hold the installed app's profile and startup lock.
if (isUnpackedPreview) app.setPath('userData', path.join(app.getPath('appData'), `${app.name}-preview`));
if(callingTestProfile)app.setPath('userData',path.join(app.getPath('temp'),`TaskChat-calling-${callingTestProfile}`));

// Set the App ID for all platforms (Windows, Mac, Linux) to ensure OS-level integrations work
app.setAppUserModelId(callingTestProfile ? `com.taskchat.callingtest.${callingTestProfile}` : isDev ? process.execPath : isUnpackedPreview ? 'com.taskchat.preview' : 'com.flowtask.chat');

let mainWindow;
let tray = null;
let isQuitting = false;
const hasTitleBarOverlay = process.platform === 'win32' || process.platform === 'linux';
const overlayWindows = new WeakSet();
app.on('before-quit', () => { isQuitting = true; });

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  if (process.platform === 'darwin' && app.dock) app.dock.show();
  mainWindow.moveTop();
  mainWindow.focus();
}

// Ensure single instance behavior — prevent second launch from opening unauthenticated LevelDB locked process
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  if (isDev) console.info('[TaskChat] TaskChat is already running. Bringing the existing window to the front.');
  app.quit();
  // Do not initialize windows, sessions or the tray in the duplicate process.
  return;
} else {
  app.on('second-instance', showMainWindow);
}
let peerOrigin = '';
if (process.platform === 'win32') {
  if (isDev) peerOrigin = process.env.TASKCHAT_FLOWTASK_URL || '';
  else {
    try {
      const navigationConfig = JSON.parse(fs.readFileSync(path.join(__dirname, '../dist/desktop-navigation.json'), 'utf8'));
      peerOrigin = navigationConfig.peerOrigins || navigationConfig.peerOrigin || '';
    }
    catch { console.warn('[TaskChat] Desktop navigation configuration is unavailable; using web links.'); }
  }
}
installNavigation({ app, ipcMain, getWindow: () => mainWindow, ownScheme: 'taskchat-desktop',
  register: app.isPackaged && !isUnpackedPreview && !callingTestProfile,
  trusted: createTrustedAppUrl({ isDev, indexPath: path.join(__dirname, '../dist/index.html') }),
});
async function openExternal(url) {
  try {
    if (await openPeer(url, { app, shell, peerOrigin, peerScheme: 'flowtask-desktop' })) return;
    await shell.openExternal(url);
  } catch { console.warn('[TaskChat] Could not open external navigation.'); }
}
function createWindow() {
  const initialSymbolColor = (nativeTheme && nativeTheme.shouldUseDarkColors) ? '#ffffff' : '#0f172a';
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 600,
    minHeight: 500,
    title: 'TaskChat',
    show: false, // Wait until ready-to-show to prevent white screen flash
    backgroundColor: '#1E1E1E', // Dark background for the window to match app theme
    icon: path.join(__dirname, isDev ? '../public/logo.png' : '../dist/logo.png'),
    titleBarStyle: 'hidden',
    ...(hasTitleBarOverlay ? {
      titleBarOverlay: { color: '#00000000', symbolColor: initialSymbolColor, height: 48 },
    } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  const capture=installDisplayCapture(mainWindow, {BrowserWindow,ipcMain,desktopCapturer,screen});
  const callWindow=mainWindow;
  installHuddleInvitations(callWindow,{ipcMain,Notification,
    createCallAlert:(invitation,onAction,onUnavailable)=>createIncomingCallWindow({BrowserWindow,ipcMain,screen,icon:path.join(__dirname,isDev?'../public/logo.png':'../dist/logo.png')},invitation,onAction,onUnavailable),
    icon:path.join(__dirname,isDev?'../public/logo.png':'../dist/logo.png'),
    showWindow:()=>{if(callWindow.isMinimized())callWindow.restore();callWindow.show();if(process.platform==='darwin' && app.dock)app.dock.show();callWindow.focus();}});


  mainWindow.once('ready-to-show', showMainWindow);
  mainWindow.on('focus', () => {
    try {
      mainWindow.flashFrame(false);
    } catch {}
  });

  if (hasTitleBarOverlay) overlayWindows.add(mainWindow);

  if (isDev) {
    // In development, load the Vite dev server
    mainWindow.loadURL('http://localhost:5174');
    mainWindow.webContents.openDevTools();
  } else {
    // In production, load the built React app
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  const security=installWindowSecurity(mainWindow, {isDev, indexPath:path.join(__dirname, '../dist/index.html'),
    onExternal: process.platform === 'win32' ? openExternal : undefined });
  installHuddlePopout(mainWindow,{BrowserWindow,ipcMain,capture,security,icon:path.join(__dirname,isDev?'../public/logo.png':'../dist/logo.png'),openExternal});
  initUpdater(mainWindow);

  // Notify renderer when window maximize state changes
  mainWindow.on('maximize', () => {
    mainWindow.webContents.send('window-maximized-change', true);
  });
  mainWindow.on('unmaximize', () => {
    mainWindow.webContents.send('window-maximized-change', false);
  });

  // Context menu on right-click (Copy Image, Copy Image Address, Copy, Paste, etc.)
  mainWindow.webContents.on('context-menu', (event, params) => {
    const menuTemplate = [];
    if (params.mediaType === 'image') {
      menuTemplate.push({
        label: 'Copy Image',
        click: () => mainWindow.webContents.copyImageAt(params.x, params.y),
      });
      if (params.srcURL) {
        menuTemplate.push({
          label: 'Copy Image Address',
          click: () => clipboard.writeText(params.srcURL),
        });
      }
      menuTemplate.push({ type: 'separator' });
    }
    if (params.selectionText) {
      menuTemplate.push({ role: 'copy' });
    }
    if (params.isEditable) {
      menuTemplate.push({ role: 'cut' });
      menuTemplate.push({ role: 'paste' });
      menuTemplate.push({ role: 'selectAll' });
    }
    if (menuTemplate.length > 0) {
      const contextMenu = Menu.buildFromTemplate(menuTemplate);
      contextMenu.popup({ window: mainWindow });
    }
  });


  // Open external links in default browser instead of the Electron app

  // Closing the Windows window must end the old renderer process so the next
  // launch loads any desktop update that was installed while the app was open.
  // Keep the existing close-to-tray behavior on macOS and Linux.
  mainWindow.on('close', (event) => {
    if (process.platform === 'win32') return;
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
      // Hide from dock on macOS
      if (process.platform === 'darwin' && app.dock) {
        app.dock.hide();
      }
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// IPC handlers for window control buttons
ipcMain.on('window-minimize', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  if (win) win.minimize();
});

ipcMain.on('window-maximize', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  if (win) {
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
  }
});

ipcMain.on('window-close', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  if (win) win.close();
});

ipcMain.handle('window-is-maximized', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  return win ? win.isMaximized() : false;
});

function assertMainWindowAuthRequest(event) {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error('Auth session storage is only available to the main app window');
  }
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Secure desktop storage is unavailable');
  }
}

function getAuthSessionPath() {
  return path.join(app.getPath('userData'), 'auth-session.enc');
}

ipcMain.handle('auth-session:read', async (event) => {
  assertMainWindowAuthRequest(event);
  try {
    const encrypted = await fs.promises.readFile(getAuthSessionPath());
    return JSON.parse(safeStorage.decryptString(encrypted));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
});

ipcMain.handle('auth-session:write', async (event, value) => {
  assertMainWindowAuthRequest(event);
  if (!value || typeof value.accessToken !== 'string' || typeof value.refreshToken !== 'string') {
    throw new Error('Invalid auth session');
  }
  const encrypted = safeStorage.encryptString(JSON.stringify(value));
  await fs.promises.writeFile(getAuthSessionPath(), encrypted, { mode: 0o600 });
  return true;
});

ipcMain.handle('auth-session:clear', async (event) => {
  assertMainWindowAuthRequest(event);
  try {
    await fs.promises.unlink(getAuthSessionPath());
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return true;
});

app.whenReady().then(() => {
  createWindow();

  // Create System Tray
  const iconPath = path.join(__dirname, isDev ? '../public/logo.png' : '../dist/logo.png');
  tray = new Tray(iconPath);
  
  const contextMenu = Menu.buildFromTemplate([
    { 
      label: 'Open TaskChat', 
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          if (process.platform === 'darwin' && app.dock) app.dock.show();
        }
      } 
    },
    { type: 'separator' },
    { 
      label: 'Quit', 
      click: () => {
        isQuitting = true;
        app.quit();
      } 
    }
  ]);
  
  tray.setToolTip('TaskChat');
  tray.setContextMenu(contextMenu);
  
  // Left click on tray icon opens the app
  tray.on('click', () => {
    if (mainWindow) {
      if (mainWindow.isVisible()) {
        mainWindow.focus();
      } else {
        mainWindow.show();
        if (process.platform === 'darwin' && app.dock) app.dock.show();
      }
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// IPC handler for notifications
ipcMain.on('show-notification', (event, { title, body, data, icon, silent }) => {
  let notifIcon = getNotificationIconPath();
  if (icon && typeof icon === 'string' && icon.startsWith('data:image/')) {
    try {
      notifIcon = nativeImage.createFromDataURL(icon);
    } catch {}
  }

  const notification = new Notification({
    title: title || 'TaskChat',
    body: body || '',
    icon: notifIcon,
    silent: silent === true,
  });

  const deliverClick = (win) => {
    if (!win || win.isDestroyed()) return;
    if (!win.isVisible()) {
      win.show();
      if (process.platform === 'darwin' && app.dock) app.dock.show();
    }
    if (win.isMinimized()) win.restore();
    win.moveTop();
    win.focus();
    win.webContents.send('notification-clicked', data);
  };

  notification.on('click', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      deliverClick(mainWindow);
    } else if (process.platform === 'darwin') {
      createWindow();
      if (mainWindow) {
        mainWindow.webContents.once('did-finish-load', () => deliverClick(mainWindow));
      }
    }
  });

  notification.show();
});

function getDesktopActivityState() {
  const isDestroyed = !mainWindow || mainWindow.isDestroyed();
  const isMinimized = !isDestroyed && mainWindow.isMinimized();
  const isVisible = !isDestroyed && mainWindow.isVisible();
  const focused = !isDestroyed && isVisible && !isMinimized && mainWindow.isFocused();
  let idleState = 'active';
  try {
    idleState = powerMonitor.getSystemIdleState(60);
  } catch {}
  return {
    focused,
    isMinimized,
    isVisible,
    idleState: idleState === 'locked' ? 'locked' : idleState === 'idle' ? 'idle' : 'active',
    screenLocked: idleState === 'locked',
    appState: isDestroyed ? 'closed' : !isVisible ? 'tray' : isMinimized ? 'minimized' : focused ? 'active' : 'background',
  };
}

function broadcastDesktopActivity() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop-activity-state', getDesktopActivityState());
  }
}

ipcMain.handle('get-desktop-activity-state', () => getDesktopActivityState());

app.whenReady().then(() => {
  powerMonitor.on('lock-screen', broadcastDesktopActivity);
  powerMonitor.on('unlock-screen', broadcastDesktopActivity);
  powerMonitor.on('suspend', broadcastDesktopActivity);
  powerMonitor.on('resume', broadcastDesktopActivity);
});

// IPC handler for taskbar badge overlay
ipcMain.on('update-taskbar-badge', (event, { count, dataUrl, description }) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  const numCount = Number(count) || 0;

  if (app.setBadgeCount) {
    try {
      app.setBadgeCount(numCount);
    } catch (err) {
      console.warn('[TaskChat] Failed to set badge count:', err);
    }
  }

  if (win && !win.isDestroyed()) {
    if (process.platform === 'win32') {
      try {
        if (numCount > 0 && dataUrl) {
          const img = nativeImage.createFromDataURL(dataUrl);
          const desc = description || `${numCount} unread chat${numCount > 1 ? 's' : ''}`;
          win.setOverlayIcon(img, desc);
        } else {
          win.setOverlayIcon(null, '');
        }
      } catch (err) {
        console.error('[TaskChat] Failed to set taskbar overlay icon:', err);
      }
    }
  }
});

// IPC handler for window flash frame (attract attention)
ipcMain.on('flash-frame', (event, flag) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  if (win && !win.isDestroyed()) {
    try {
      win.flashFrame(Boolean(flag));
    } catch (err) {
      console.error('[TaskChat] Failed to toggle flash frame:', err);
    }
  }
});

// Allow renderer to change titleBarOverlay dynamically
ipcMain.on('set-title-bar-overlay', (event, options) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  // The method exists even on windows created without an overlay. Only update
  // windows we enabled, and ignore late events after their window has closed.
  if (!win || win.isDestroyed() || !overlayWindows.has(win)) return;
  if (!options || typeof options.symbolColor !== 'string') return;
  try {
    win.setTitleBarOverlay({ symbolColor: options.symbolColor });
  } catch (error) {
    console.error('[TaskChat] Failed to update window controls:', error);
  }
});
