import puppeteer from 'puppeteer-core';
import path from 'path';
import { mkdir } from 'fs/promises';
import { existsSync, readFileSync } from 'fs';
import { app, BrowserWindow, shell, ipcMain } from 'electron';
import nodemailer from 'nodemailer';
import { autoUpdater } from 'electron-updater';
import log from 'electron-log';
import * as admin from 'firebase-admin';

import MenuBuilder from './menu';
import { resolveHtmlPath } from './util';

// ==========================================
// 1. AUTO UPDATER
// ==========================================

class AppUpdater {
  constructor() {
    // لا نتحقق من التحديثات أثناء التطوير
    if (!app.isPackaged) {
      console.log('Auto Update: Development mode');
      return;
    }
    log.transports.file.level = 'info';
    autoUpdater.logger = log;

    autoUpdater.on('checking-for-update', () => {
      log.info('Checking for updates...');
    });

    autoUpdater.on('update-available', (info) => {
      log.info('Update available:', info.version);
    });

    autoUpdater.on('update-not-available', () => {
      log.info('Application is up to date.');
    });

    autoUpdater.on('error', (error) => {
      log.error('Auto Update Error:', error);
    });

    autoUpdater.on('update-downloaded', (info) => {
      log.info('Update downloaded:', info.version);
    });

    autoUpdater.checkForUpdatesAndNotify().catch((error) => {
      log.error('Update check failed:', error);
    });
  }
}

// ==========================================
// 2. GLOBAL VARIABLES
// ==========================================

let mainWindow: BrowserWindow | null = null;
let isAdminInitialized = false;

// ==========================================
// 3. FIREBASE ADMIN INITIALIZATION
// ==========================================

try {
  const serviceAccountPath = app.isPackaged
    ? path.join(process.resourcesPath, 'serviceAccountKey.json')
    : path.resolve(__dirname, '../../serviceAccountKey.json');

  console.log(
    'Attempting to initialize Firebase Admin from:',
    serviceAccountPath,
  );

  if (existsSync(serviceAccountPath)) {
    const serviceAccount = JSON.parse(
      readFileSync(serviceAccountPath, 'utf8'),
    );

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });

    isAdminInitialized = true;

    console.log('Firebase Admin initialized successfully');
  } else {
    const altPath = path.resolve(
      process.cwd(),
      'serviceAccountKey.json',
    );

    console.log('Checking alternative path:', altPath);

    if (existsSync(altPath)) {
      const serviceAccount = JSON.parse(
        readFileSync(altPath, 'utf8'),
      );

      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });

      isAdminInitialized = true;

      console.log(
        'Firebase Admin initialized successfully from CWD',
      );
    } else {
      console.error(
        'CRITICAL: serviceAccountKey.json not found in any path',
      );
    }
  }
} catch (error: any) {
  console.error('Firebase Admin init failed:', error.message);
}

// ==========================================
// 4. FIREBASE IPC HANDLERS
// ==========================================

ipcMain.handle(
  'change-password',
  async (_, { uid, newPassword }) => {
    if (admin.apps.length === 0) {
      return {
        success: false,
        error: 'Firebase Admin NOT initialized. Please check serviceAccountKey.json.',
      };
    }

    try {
      await admin.auth().updateUser(uid, {
        password: newPassword,
      });

      return { success: true };
    } catch (error: any) {
      return {
        success: false,
        error: error.message,
      };
    }
  },
);

ipcMain.handle('check-admin-status', async () => {
  return isAdminInitialized;
});

ipcMain.handle(
  'create-user',
  async (_, { email, password, displayName }) => {
    if (admin.apps.length === 0) {
      console.error(
        'IPC create-user called but Admin SDK not initialized.',
      );

      return {
        success: false,
        error: 'Firebase Admin NOT initialized',
      };
    }

    try {
      const userRecord = await admin.auth().createUser({
        email,
        password,
        displayName,
      });

      return {
        success: true,
        uid: userRecord.uid,
      };
    } catch (error: any) {
      if (error.code === 'auth/email-already-exists') {
        try {
          const existingUser = await admin
            .auth()
            .getUserByEmail(email);

          return {
            success: true,
            uid: existingUser.uid,
            alreadyExists: true,
          };
        } catch (fetchError: any) {
          return {
            success: false,
            error: fetchError.message,
          };
        }
      }

      return {
        success: false,
        error: error.message,
      };
    }
  },
);

ipcMain.handle('delete-user', async (_, { uid }) => {
  if (admin.apps.length === 0) {
    return {
      success: false,
      error: 'Firebase Admin NOT initialized',
    };
  }

  try {
    await admin.auth().deleteUser(uid);

    console.log(
      `Successfully deleted user ${uid} from Auth`,
    );

    return { success: true };
  } catch (error: any) {
    console.error(
      `Error deleting user ${uid}:`,
      error.message,
    );

    return {
      success: false,
      error: error.message,
    };
  }
});

// ==========================================
// 5. EMAIL IPC HANDLER
// ==========================================

ipcMain.handle(
  'send-email',
  async (_, { to, subject, body, auth }) => {
    try {
      const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: {
          user: auth.user,
          pass: auth.pass,
        },
      });

      const mailOptions = {
        from: auth.user,
        to,
        subject,
        text: body,
      };

      await transporter.sendMail(mailOptions);

      return { success: true };
    } catch (error: any) {
      console.error('Email send error:', error);

      return {
        success: false,
        error: error.message,
      };
    }
  },
);

// ==========================================
// 6. IPC EXAMPLE
// ==========================================

ipcMain.on('ipc-example', async (event, arg) => {
  const msgTemplate = (pingPong: string) =>
    `IPC test: ${pingPong}`;

  console.log(msgTemplate(arg));

  event.reply(
    'ipc-example',
    msgTemplate('pong'),
  );
});

// ==========================================
// 7. OPEN EXTERNAL LINKS
// ==========================================

ipcMain.on('open-external-link', (_, url) => {
  shell.openExternal(url);
});

// ==========================================
// 8. PDF PRINTING
// ==========================================

ipcMain.handle(
  'print',
  async (
    _,
    pdfs: { content: string; name: string }[],
    folder: string,
  ) => {
    const desktopPath = app.getPath('desktop');

    const absencePath = path.join(
      desktopPath,
      'Absence',
    );

    const folderPath = path.join(
      absencePath,
      folder,
    );

    if (!existsSync(absencePath)) {
      await mkdir(absencePath);
    }

    if (!existsSync(folderPath)) {
      await mkdir(folderPath);
    }

    const browser = await puppeteer.launch({
      executablePath:
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    });

    try {
      const page = await browser.newPage();

      for (let i = 0; i < pdfs.length; i += 1) {
        const pdf = pdfs[i];

        await page.setContent(pdf.content);

        await page.pdf({
          path: path.join(
            folderPath,
            `${pdf.name}.pdf`,
          ),
          scale: 1,
        });
      }
    } finally {
      await browser.close();
    }

    return 1;
  },
);

// ==========================================
// 9. PRODUCTION CONFIGURATION
// ==========================================

if (process.env.NODE_ENV === 'production') {
  const sourceMapSupport = require('source-map-support');
  sourceMapSupport.install();
}

const isDebug =
  process.env.NODE_ENV === 'development' ||
  process.env.DEBUG_PROD === 'true';

// ==========================================
// 10. INSTALL DEV EXTENSIONS
// ==========================================

const installExtensions = async () => {
  const installer = require('electron-devtools-installer');

  const forceDownload = !!process.env.UPGRADE_EXTENSIONS;

  const extensions = ['REACT_DEVELOPER_TOOLS'];

  return installer
    .default(
      extensions.map((name: string) => installer[name]),
      forceDownload,
    )
    .catch(console.log);
};

// ==========================================
// 11. CREATE MAIN WINDOW
// ==========================================

const createWindow = async () => {
  if (isDebug) {
    await installExtensions();
  }

  const RESOURCES_PATH = app.isPackaged
    ? path.join(process.resourcesPath, 'assets')
    : path.join(__dirname, '../../assets');

  const { nativeImage } = require('electron');

  const iconPath = app.isPackaged
    ? path.join(
        process.resourcesPath,
        'assets',
        'icon.png',
      )
    : path.join(
        __dirname,
        '../../src/renderer/assets/Logo_ofppt.png',
      );

  const appIcon = nativeImage.createFromPath(iconPath);

  const preloadPath = app.isPackaged
    ? path.join(__dirname, 'preload.js')
    : path.resolve(
        __dirname,
        'preload.bundle.dev.js',
      );

  console.log('Preload path:', preloadPath);

  mainWindow = new BrowserWindow({
    show: false,
    width: 1024,
    height: 728,
    title: 'Gestion de Présence des stagiaires',
    icon: appIcon,

    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.setIcon(appIcon);

  mainWindow.loadURL(
    resolveHtmlPath('index.html'),
  );

  mainWindow.on('ready-to-show', () => {
    if (!mainWindow) {
      throw new Error('"mainWindow" is not defined');
    }

    if (process.env.START_MINIMIZED) {
      mainWindow.minimize();
    } else {
      mainWindow.show();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  const menuBuilder = new MenuBuilder(mainWindow);

  menuBuilder.buildMenu();

  // Open URLs in the user's browser
  mainWindow.webContents.setWindowOpenHandler(
    (edata) => {
      shell.openExternal(edata.url);

      return { action: 'deny' };
    },
  );

  mainWindow.setMenu(null);
};

// ==========================================
// 12. WINDOW EVENTS
// ==========================================

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// ==========================================
// 13. APP READY
// ==========================================

app
  .whenReady()
  .then(() => {
    // Create application window
    createWindow();

    // Start automatic updates only once
    new AppUpdater();

    app.on('activate', () => {
      if (mainWindow === null) {
        createWindow();
      }
    });
  })
  .catch(console.log);

