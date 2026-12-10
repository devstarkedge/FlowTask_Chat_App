/**
 * Patches react-native-webrtc's Android MediaProjection & ScreenCaptureController
 * classes to prevent device-specific and OS-version crashes and blank screen captures:
 * 1. MediaProjectionService: catch SecurityException /
 *    ForegroundServiceStartNotAllowedException on Android 14+ OEMs, clear
 *    superseded/aborted startFuture instances, and fail the pending promise
 *    instead of crashing the app.
 * 2. MediaProjectionNotification: fall back to application icon if ic_notification
 *    resource is missing.
 * 3. GetUserMediaImpl:
 *    - Replace CompletableFuture.orTimeout (API 31+ / Android 12+) with an
 *      API-24-compatible Handler timeout so Android 11 and earlier do not crash
 *      with NoSuchMethodError when granting screen-capture permission.
 *    - Guard against null activity / null permission Intent data / null promise.
 *    - Wrap createScreenStream() in try/catch(Throwable) and abort the service
 *      on failure so native/OOM errors reject the promise instead of crashing.
 *    - Fall back to application resources / context if getCurrentActivity() is null.
 * 4. ScreenCaptureController & AbstractVideoCaptureController:
 *    - Guard OrientationEventListener against null/non-Activity context, disable
 *      orientationListener on dispose(), and align scaled dimensions to even numbers.
 *    - Guard stopCapture() against null videoCapturer / RuntimeException.
 */
const fs = require('node:fs');
const path = require('node:path');

const webrtcJavaDir = path.join(
  __dirname,
  '..',
  'node_modules',
  'react-native-webrtc',
  'android',
  'src',
  'main',
  'java',
  'com',
  'oney',
  'WebRTCModule'
);

function patchFile(filename, marker, transform) {
  const filePath = path.join(webrtcJavaDir, filename);
  if (!fs.existsSync(filePath)) {
    console.log(`[postinstall] ${filename} not found, skipping.`);
    return;
  }
  const original = fs.readFileSync(filePath, 'utf8');
  if (original.includes(marker)) {
    console.log(`[postinstall] ${filename} already patched.`);
    return;
  }
  const updated = transform(original);
  if (updated === original) {
    console.warn(`[postinstall] ${filename} pattern not matched, skipping.`);
    return;
  }
  fs.writeFileSync(filePath, updated, 'utf8');
  console.log(`[postinstall] Patched ${filename}.`);
}

patchFile('MediaProjectionService.java', 'Failed to start MediaProjection foreground service', (src) =>
  src.replace(
    `        Notification notification = MediaProjectionNotification.buildMediaProjectionNotification(this);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }

        CompletableFuture<Void> fut = startFuture;

        if (fut != null) {
            startFuture = null;
            fut.complete(null);
        }`,
    `        try {
            Notification notification = MediaProjectionNotification.buildMediaProjectionNotification(this);

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }

            CompletableFuture<Void> fut = startFuture;

            if (fut != null) {
                startFuture = null;
                fut.complete(null);
            }
        } catch (RuntimeException e) {
            Log.e(TAG, "Failed to start MediaProjection foreground service", e);
            try {
                Notification fallbackNotification = MediaProjectionNotification.buildMediaProjectionNotification(this);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(NOTIFICATION_ID, fallbackNotification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
                } else {
                    startForeground(NOTIFICATION_ID, fallbackNotification);
                }
            } catch (RuntimeException ignored) {
                // Best-effort to satisfy startForegroundService() contract before stopSelf().
            }
            CompletableFuture<Void> fut = startFuture;
            if (fut != null) {
                startFuture = null;
                fut.completeExceptionally(e);
            }
            stopSelf();
        }`
  )
);

patchFile('MediaProjectionService.java', 'FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK', (src) =>
  src.replace(
    `        } catch (RuntimeException e) {
            Log.e(TAG, "Failed to start MediaProjection foreground service", e);
            CompletableFuture<Void> fut = startFuture;
            if (fut != null) {
                startFuture = null;
                fut.completeExceptionally(e);
            }
            stopSelf();
        }`,
    `        } catch (RuntimeException e) {
            Log.e(TAG, "Failed to start MediaProjection foreground service", e);
            try {
                Notification fallbackNotification = MediaProjectionNotification.buildMediaProjectionNotification(this);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(NOTIFICATION_ID, fallbackNotification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
                } else {
                    startForeground(NOTIFICATION_ID, fallbackNotification);
                }
            } catch (RuntimeException ignored) {
                // Best-effort to satisfy startForegroundService() contract before stopSelf().
            }
            CompletableFuture<Void> fut = startFuture;
            if (fut != null) {
                startFuture = null;
                fut.completeExceptionally(e);
            }
            stopSelf();
        }`
  )
);

patchFile('MediaProjectionService.java', 'Superseded by new MediaProjection launch', (src) => {
  let out = src.replace(
    `        CompletableFuture<Void> future = new CompletableFuture<>();

        startFuture = future;`,
    `        CompletableFuture<Void> prev = startFuture;
        if (prev != null && !prev.isDone()) {
            prev.completeExceptionally(new RuntimeException("Superseded by new MediaProjection launch"));
        }

        CompletableFuture<Void> future = new CompletableFuture<>();

        startFuture = future;`
  );
  out = out.replace(
    `        Intent intent = new Intent(context, MediaProjectionService.class);
        context.stopService(intent);`,
    `        CompletableFuture<Void> fut = startFuture;
        if (fut != null && !fut.isDone()) {
            startFuture = null;
            fut.completeExceptionally(new RuntimeException("MediaProjection service aborted"));
        }

        Intent intent = new Intent(context, MediaProjectionService.class);
        context.stopService(intent);`
  );
  return out;
});

patchFile('MediaProjectionService.java', 'onTaskRemoved(', (src) =>
  src.replace(
    `    @Override
    public IBinder onBind(Intent intent) {`,
    `    @Override
    public void onTaskRemoved(Intent rootIntent) {
        CompletableFuture<Void> fut = startFuture;
        if (fut != null && !fut.isDone()) {
            startFuture = null;
            fut.completeExceptionally(new RuntimeException("MediaProjection service stopped on task removal"));
        }
        try {
            stopForeground(true);
        } catch (RuntimeException ignored) {
        }
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public IBinder onBind(Intent intent) {`
  )
);

patchFile('MediaProjectionNotification.java', 'smallIcon == 0', (src) =>
  src.replace(
    `                .setSmallIcon(
                        context.getResources().getIdentifier("ic_notification", "drawable", context.getPackageName()))`,
    `                .setSmallIcon(
                        getSmallIconResId(context))`
  ).replace(
    `    static Notification buildMediaProjectionNotification(Context context) {`,
    `    private static int getSmallIconResId(Context context) {
        int smallIcon = context.getResources().getIdentifier("ic_notification", "drawable", context.getPackageName());
        if (smallIcon == 0) {
            smallIcon = context.getApplicationInfo().icon;
        }
        return smallIcon;
    }

    static Notification buildMediaProjectionNotification(Context context) {`
  )
);

patchFile('GetUserMediaImpl.java', 'Context captureContext = activity != null ? activity : reactContext;', (src) => {
  let out = src.replace(
    `        } else {
            promise.reject(new RuntimeException("MediaProjectionManager is null."));
        }`,
    `        } else {
            this.displayMediaPromise = null;
            promise.reject(new RuntimeException("MediaProjectionManager is null."));
        }`
  );
  out = out.replace(
    `    private VideoTrack createScreenTrack() {
        DisplayMetrics displayMetrics = DisplayUtils.getDisplayMetrics(reactContext.getCurrentActivity());
        int width = displayMetrics.widthPixels;
        int height = displayMetrics.heightPixels;
        ScreenCaptureController screenCaptureController = new ScreenCaptureController(
                reactContext.getCurrentActivity(), width, height, mediaProjectionPermissionResultData, resolutionScale);
        return createVideoTrack(screenCaptureController);
    }`,
    `    private VideoTrack createScreenTrack() {
        Activity activity = reactContext.getCurrentActivity();
        DisplayMetrics displayMetrics = activity != null
                ? DisplayUtils.getDisplayMetrics(activity)
                : reactContext.getResources().getDisplayMetrics();
        int width = displayMetrics.widthPixels;
        int height = displayMetrics.heightPixels;
        Context captureContext = activity != null ? activity : reactContext;
        ScreenCaptureController screenCaptureController = new ScreenCaptureController(
                captureContext, width, height, mediaProjectionPermissionResultData, resolutionScale);
        return createVideoTrack(screenCaptureController);
    }`
  );
  return out;
});

patchFile('GetUserMediaImpl.java', 'MediaProjectionService start timed out', (src) =>
  src.replace(
    `                    if (resultCode != Activity.RESULT_OK) {
                        displayMediaPromise.reject("DOMException", "NotAllowedError");
                        displayMediaPromise = null;
                        return;
                    }

                    mediaProjectionPermissionResultData = data;

                    MediaProjectionService.launch(activity)
                        .orTimeout(10, TimeUnit.SECONDS)
                        .whenCompleteAsync((value, error) -> {
                            if (error != null) {
                                Log.e(TAG, "Failed to start MediaProjection service", error);
                                displayMediaPromise.reject("DOMException", "AbortError");
                                displayMediaPromise = null;
                                mediaProjectionPermissionResultData = null;
                                return;
                            }

                            createScreenStream();
                        }, ThreadUtils.getExecutor());`,
    `                    if (resultCode != Activity.RESULT_OK || data == null) {
                        displayMediaPromise.reject("DOMException", "NotAllowedError");
                        displayMediaPromise = null;
                        return;
                    }

                    mediaProjectionPermissionResultData = data;
                    final Context launchContext = activity != null ? activity : reactContext;
                    final java.util.concurrent.CompletableFuture<Void> launchFuture =
                            MediaProjectionService.launch(launchContext);
                    final android.os.Handler timeoutHandler =
                            new android.os.Handler(android.os.Looper.getMainLooper());
                    final Runnable timeoutTask = () -> {
                        if (!launchFuture.isDone()) {
                            Log.e(TAG, "Timed out waiting for MediaProjectionService to start");
                            launchFuture.completeExceptionally(
                                    new java.util.concurrent.TimeoutException("MediaProjectionService start timed out"));
                            MediaProjectionService.abort(launchContext.getApplicationContext());
                        }
                    };
                    timeoutHandler.postDelayed(timeoutTask, 10000L);

                    launchFuture.whenCompleteAsync((value, error) -> {
                        timeoutHandler.removeCallbacks(timeoutTask);
                        if (error != null) {
                            Log.e(TAG, "Failed to start MediaProjection service", error);
                            Promise pending = displayMediaPromise;
                            displayMediaPromise = null;
                            mediaProjectionPermissionResultData = null;
                            if (pending != null) {
                                pending.reject("DOMException", "AbortError");
                            }
                            return;
                        }

                        try {
                            createScreenStream();
                        } catch (Throwable t) {
                            Log.e(TAG, "Failed to create screen stream", t);
                            MediaProjectionService.abort(reactContext.getApplicationContext());
                            Promise pending = displayMediaPromise;
                            displayMediaPromise = null;
                            mediaProjectionPermissionResultData = null;
                            if (pending != null) {
                                pending.reject("DOMException", "AbortError");
                            }
                        }
                    }, ThreadUtils.getExecutor());`
  )
);

patchFile('AbstractVideoCaptureController.java', 'Failed to stop capture', (src) =>
  src.replace(
    `    public boolean stopCapture() {
        try {
            videoCapturer.stopCapture();
            return true;
        } catch (InterruptedException e) {
            return false;
        }
    }`,
    `    public boolean stopCapture() {
        try {
            if (videoCapturer != null) {
                videoCapturer.stopCapture();
            }
            return true;
        } catch (InterruptedException e) {
            return false;
        } catch (RuntimeException e) {
            Log.w(TAG, "Failed to stop capture", e);
            return true;
        }
    }`
  )
);

patchFile('ScreenCaptureController.java', 'evenDimension(', (src) => {
  let out = src.replace(
    `    public ScreenCaptureController(Context context, int width, int height, Intent mediaProjectionPermissionResultData, float resolutionScale) {
        super((int)(width * resolutionScale), (int)(height * resolutionScale), DEFAULT_FPS);`,
    `    private static int evenDimension(int value) {
        return Math.max(16, value & ~15);
    }

    public ScreenCaptureController(Context context, int width, int height, Intent mediaProjectionPermissionResultData, float resolutionScale) {
        super(evenDimension((int)(width * resolutionScale)), evenDimension((int)(height * resolutionScale)), DEFAULT_FPS);`
  );
  out = out.replace(
    `            @Override
            public void onOrientationChanged(int orientation) {
                DisplayMetrics displayMetrics = DisplayUtils.getDisplayMetrics((Activity) context);
                final int width = (int)(displayMetrics.widthPixels * resolutionScale);
                final int height = (int)(displayMetrics.heightPixels * resolutionScale);`,
    `            @Override
            public void onOrientationChanged(int orientation) {
                if (!(context instanceof Activity)) {
                    return;
                }
                final int width;
                final int height;
                try {
                    DisplayMetrics displayMetrics = DisplayUtils.getDisplayMetrics((Activity) context);
                    width = evenDimension((int)(displayMetrics.widthPixels * resolutionScale));
                    height = evenDimension((int)(displayMetrics.heightPixels * resolutionScale));
                } catch (Exception ex) {
                    return;
                }`
  );
  out = out.replace(
    `    @Override
    public void dispose() {
        MediaProjectionService.abort(context);
        super.dispose();
    }`,
    `    @Override
    public void dispose() {
        orientationListener.disable();
        MediaProjectionService.abort(context);
        super.dispose();
    }`
  );
  return out;
});

patchFile('ScreenCaptureController.java', 'value & ~15', (src) =>
  src
    .replace('private static final int DEFAULT_FPS = 30;', 'private static final int DEFAULT_FPS = 15;')
    .replace('return Math.max(2, value & ~1);', 'return Math.max(16, value & ~15);')
);
