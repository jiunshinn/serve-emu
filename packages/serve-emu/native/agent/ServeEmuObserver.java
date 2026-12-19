import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.graphics.Point;
import android.graphics.Rect;
import android.os.Build;
import android.os.HandlerThread;
import android.os.Looper;
import android.view.Display;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeoutException;

/** Read-only shell helper. Only the line protocol goes to stdout. */
@SuppressWarnings("deprecation")
public final class ServeEmuObserver {
    private static final String UNAVAILABLE = "{\"error\":\"unavailable\"}";
    private static final String TOO_LARGE = "{\"error\":\"limit\"}";
    private static final class TreeLimit extends RuntimeException {}
    private static final int MAX_BYTES = 1024 * 1024;
    private static final int MAX_NODES = 4096;
    // Fetch the root and descendants with the same policy. Mixed policies
    // can omit children while Android fills the accessibility cache.
    private static final int PREFETCH = AccessibilityNodeInfo.FLAG_PREFETCH_UNINTERRUPTIBLE
        | AccessibilityNodeInfo.FLAG_PREFETCH_DESCENDANTS_DEPTH_FIRST;

    /** A transition can expose a partial window twice before its slide finishes. */
    private static final class Windows implements UiAutomation.OnAccessibilityEventListener {
        // One Android callback thread writes the revision. Only main reads it.
        private volatile int revision = 1;
        private int settled;

        @Override
        public void onAccessibilityEvent(AccessibilityEvent event) {
            int type = event.getEventType();
            if (type == AccessibilityEvent.TYPE_WINDOWS_CHANGED
                    || type == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) revision++;
        }

        void settle(UiAutomation automation) {
            int current = revision;
            if (settled == current) return;
            try {
                UiAutomation.class.getMethod("syncInputTransactions").invoke(automation);
            } catch (ReflectiveOperationException | LinkageError unavailable) {
                try {
                    automation.waitForIdle(100, 500);
                } catch (TimeoutException busy) {
                    // The host still checks the tree again before any input.
                }
            }
            settled = current;
        }
    }

    private final Point size;
    private final boolean grouped;
    private final StringBuilder nodes = new StringBuilder();
    private int visited;
    private int visible;
    private int bytes;

    private ServeEmuObserver(Point size, boolean grouped) {
        this.size = size;
        this.grouped = grouped;
    }

    private static String field(CharSequence value) {
        if (value == null) return "";
        if (value.length() > 8192) throw new TreeLimit();
        return value.toString();
    }

    private void visit(AccessibilityNodeInfo node, int depth) throws Exception {
        if (node == null) throw new IllegalStateException();
        if (depth > 64 || ++visited > MAX_NODES) throw new TreeLimit();
        Rect rect = new Rect();
        node.getBoundsInScreen(rect);
        if (node.isVisibleToUser() && rect.intersect(0, 0, size.x, size.y) && !rect.isEmpty()) {
            boolean secret = node.isPassword();
            String json = new JSONObject()
                .put("id", Integer.toString(visible++))
                .put("text", secret ? "" : field(node.getText()))
                .put("contentDescription", secret ? "" : field(node.getContentDescription()))
                .put("resourceId", field(node.getViewIdResourceName()))
                .put("className", field(node.getClassName()))
                .put("packageName", field(node.getPackageName()))
                .put("clickable", node.isClickable())
                .put("enabled", node.isEnabled())
                .put("checked", node.isCheckable() ? Boolean.valueOf(node.isChecked()) : null)
                .put("focused", node.isFocused() ? Boolean.TRUE : null)
                .put("selected", node.isSelected() ? Boolean.TRUE : null)
                .put("bounds", new JSONObject().put("left", rect.left).put("top", rect.top)
                    .put("right", rect.right).put("bottom", rect.bottom))
                .toString();
            bytes += json.getBytes(StandardCharsets.UTF_8).length + 1;
            if (bytes > MAX_BYTES) throw new TreeLimit();
            if (visible > 1) nodes.append(',');
            nodes.append(json);
        }
        // Invisible containers can have visible children.
        int count = node.getChildCount();
        if (count > MAX_NODES - visited) throw new TreeLimit();
        for (int i = 0; i < count; i++) {
            AccessibilityNodeInfo child = grouped ? node.getChild(i, PREFETCH) : node.getChild(i);
            try {
                visit(child, depth + 1);
            } finally {
                if (child != null) child.recycle();
            }
        }
    }

    private static Point displaySize() throws Exception {
        Class<?> manager = Class.forName("android.hardware.display.DisplayManagerGlobal");
        Object instance = manager.getMethod("getInstance").invoke(null);
        Display display = (Display) manager.getMethod("getRealDisplay", int.class)
            .invoke(instance, Display.DEFAULT_DISPLAY);
        Point size = new Point();
        display.getRealSize(size);
        if (size.x <= 0 || size.y <= 0) throw new IllegalStateException();
        return size;
    }

    private static String snapshot(UiAutomation automation) throws Exception {
        if (Build.VERSION.SDK_INT >= 33) {
            try {
                return snapshot(automation, true);
            } catch (ReflectiveOperationException | LinkageError unsupported) {
                // Some platform versions expose only the no-argument getter.
            }
        }
        return snapshot(automation, false);
    }

    private static String snapshot(UiAutomation automation, boolean grouped) throws Exception {
        Point size = displaySize();
        ServeEmuObserver tree = new ServeEmuObserver(size, grouped);
        if (Build.VERSION.SDK_INT >= 34) automation.clearCache();
        else {
            AccessibilityServiceInfo info = automation.getServiceInfo();
            if (info == null) return UNAVAILABLE;
            automation.setServiceInfo(info);
        }
        AccessibilityNodeInfo root = grouped
            ? (AccessibilityNodeInfo) UiAutomation.class.getMethod("getRootInActiveWindow", int.class)
                .invoke(automation, PREFETCH)
            : automation.getRootInActiveWindow();
        if (root == null) return UNAVAILABLE;
        int windowId = root.getWindowId();
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                AccessibilityWindowInfo window = root.getWindow();
                if (window == null) return UNAVAILABLE;
                try {
                    if (window.getDisplayId() != Display.DEFAULT_DISPLAY) {
                        return "{\"error\":\"display\"}";
                    }
                } finally {
                    window.recycle();
                }
            }
            tree.visit(root, 0);
        } finally {
            root.recycle();
        }
        if (tree.visible == 0 || !size.equals(displaySize())) return UNAVAILABLE;
        String prefix = "{\"width\":" + size.x + ",\"height\":" + size.y
            + ",\"windowId\":" + windowId + ",\"nodes\":[";
        if (prefix.length() + tree.bytes + 2 > MAX_BYTES) return TOO_LARGE;
        return prefix + tree.nodes + "]}";
    }

    // app_process has no Instrumentation instance. Use the platform shell connection.
    private static UiAutomation connect(Looper looper) throws Exception {
        Object connection = Class.forName("android.app.UiAutomationConnection")
            .getConstructor().newInstance();
        UiAutomation automation = UiAutomation.class
            .getConstructor(Looper.class, Class.forName("android.app.IUiAutomationConnection"))
            .newInstance(looper, connection);
        UiAutomation.class.getMethod("connect", int.class)
            .invoke(automation, UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
        if (Build.VERSION.SDK_INT >= 30) {
            AccessibilityServiceInfo info = automation.getServiceInfo();
            if (info == null) throw new IllegalStateException("Missing automation service information");
            info.flags |= AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
            automation.setServiceInfo(info);
        }
        return automation;
    }

    private static String readCommand(BufferedReader input) throws java.io.IOException {
        StringBuilder command = new StringBuilder();
        int c;
        while ((c = input.read()) != -1 && c != '\n') {
            if (command.length() < 16) command.append((char) c);
        }
        if (c == -1 && command.length() == 0) return null;
        return command.toString().trim();
    }

    public static void main(String[] args) {
        HandlerThread callbacks = new HandlerThread("observer");
        UiAutomation automation = null;
        try {
            if (Looper.getMainLooper() == null) Looper.prepareMainLooper();
            callbacks.start();
            Windows windows = new Windows();
            BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
            String line;
            while ((line = readCommand(input)) != null && !"quit".equals(line)) {
                if (!"snapshot".equals(line)) continue;
                String response;
                if (automation == null) {
                    try {
                        automation = connect(callbacks.getLooper());
                        automation.setOnAccessibilityEventListener(windows);
                    } catch (Exception | LinkageError failure) {
                        // The host can start a clean process on the next read.
                        break;
                    }
                }
                try {
                    windows.settle(automation);
                    response = snapshot(automation);
                } catch (TreeLimit limit) {
                    response = TOO_LARGE;
                } catch (Exception | LinkageError failure) {
                    response = UNAVAILABLE;
                }
                byte[] data = (response + "\n").getBytes(StandardCharsets.UTF_8);
                System.out.write(data, 0, data.length);
                System.out.flush();
                if (System.out.checkError()) break;
            }
        } catch (java.io.IOException closed) {
            // The shell disconnected.
        } finally {
            // Android releases this shell process's automation service on
            // Binder death. UiAutomationConnection.disconnect() would also
            // overwrite rotation changes made by the user since startup.
            callbacks.quitSafely();
            System.exit(0);
        }
    }
}
