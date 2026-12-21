package dev.serveemu;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.graphics.Bitmap;
import android.graphics.Point;
import android.graphics.Rect;
import android.os.HandlerThread;
import android.os.Looper;
import android.util.JsonWriter;
import android.view.Display;
import android.view.accessibility.AccessibilityNodeInfo;
import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.OutputStreamWriter;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.zip.Deflater;
import java.util.zip.DeflaterOutputStream;

/** ADB shell helper. D returns a JSON line. S returns a length-prefixed binary frame. */
public final class TreeReader {
    private JsonWriter out;
    private final Point size = new Point();
    private int index;
    private byte[] scanlines;

    // PNG needs a filter byte at the start of each row. Insert these in place,
    // working backwards so that we only need one full-size pixel buffer.
    private boolean capture(UiAutomation ui, DataOutputStream pipe) throws Exception {
        Bitmap bitmap = ui.takeScreenshot();
        if (bitmap == null) return false;
        int width = bitmap.getWidth(), height = bitmap.getHeight();
        int stride = width * 4;
        try {
            // Only handle tightly packed, opaque sRGB RGBA pixels. Other
            // formats need the device's native color conversion.
            if (bitmap.getConfig() != Bitmap.Config.ARGB_8888 || bitmap.hasAlpha()
                    || bitmap.getColorSpace() == null || !bitmap.getColorSpace().isSrgb()
                    || bitmap.getRowBytes() != stride || (long) (stride + 1) * height > 32 * 1024 * 1024) {
                return false;
            }
            int length = (stride + 1) * height;
            if (scanlines == null || scanlines.length != length) scanlines = new byte[length];
            bitmap.copyPixelsToBuffer(ByteBuffer.wrap(scanlines));
        } finally {
            bitmap.recycle();
        }
        for (int y = height - 1; y >= 0; --y) {
            int start = y * (stride + 1);
            System.arraycopy(scanlines, y * stride, scanlines, start + 1, stride);
            scanlines[start] = 0;
        }
        ByteArrayOutputStream data = new ByteArrayOutputStream();
        Deflater compressor = new Deflater(Deflater.BEST_SPEED);
        try {
            DeflaterOutputStream zip = new DeflaterOutputStream(data, compressor, 32768);
            zip.write(scanlines);
            zip.finish();
        } finally {
            compressor.end();
        }
        pipe.writeInt(data.size() + 8);
        pipe.writeInt(width);
        pipe.writeInt(height);
        data.writeTo(pipe);
        return true;
    }

    private static String text(CharSequence value) {
        return value == null ? "" : value.toString();
    }

    private void visit(AccessibilityNodeInfo node) throws Exception {
        Rect r = new Rect();
        node.getBoundsInScreen(r);
        if (r.intersect(0, 0, size.x, size.y) && !r.isEmpty()) {
            out.beginObject()
                .name("id").value(Integer.toString(index++))
                .name("text").value(text(node.getText()))
                .name("contentDescription").value(text(node.getContentDescription()))
                .name("resourceId").value(text(node.getViewIdResourceName()))
                .name("className").value(text(node.getClassName()))
                .name("packageName").value(text(node.getPackageName()))
                .name("clickable").value(node.isClickable())
                .name("enabled").value(node.isEnabled())
                .name("bounds").beginObject()
                .name("left").value(r.left).name("top").value(r.top)
                .name("right").value(r.right).name("bottom").value(r.bottom)
                .endObject().endObject();
        }
        int count = node.getChildCount();
        for (int i = 0; i < count; ++i) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child != null && child.isVisibleToUser()) visit(child);
        }
    }

    private void serve(UiAutomation ui) throws Exception {
        AccessibilityServiceInfo info = ui.getServiceInfo();
        info.flags |= AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
                    | AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS;
        ui.setServiceInfo(info);
        Class<?> displays = Class.forName("android.hardware.display.DisplayManagerGlobal");
        Object manager = displays.getMethod("getInstance").invoke(null);
        Display display = (Display) displays.getMethod("getRealDisplay", int.class).invoke(manager, 0);
        OutputStreamWriter stream = new OutputStreamWriter(System.out, StandardCharsets.UTF_8);
        DataOutputStream pipe = new DataOutputStream(System.out);
        int command;
        while ((command = System.in.read()) != -1) {
            if (command == 'S') {
                if (!capture(ui, pipe)) pipe.writeInt(0);
                pipe.flush();
                if (System.out.checkError()) break;
                continue;
            }
            if (command != 'D') return;
            // Registration and window transitions can temporarily leave no
            // active root. Only wait in that case, never on the normal path.
            AccessibilityNodeInfo root = null;
            for (int attempt = 0; attempt <= 10 && root == null; attempt++) {
                if (attempt > 0) Thread.sleep(50);
                if (!ui.clearCache()) return;
                root = ui.getRootInActiveWindow();
            }
            if (root == null) return;
            display.getRealSize(size);
            index = 0;
            out = new JsonWriter(stream);
            out.beginArray();
            visit(root);
            out.endArray();
            out.flush();
            System.out.write(10);
            System.out.flush();
            if (System.out.checkError()) break;
        }
    }

    public static void main(String[] args) throws Exception {
        Looper.prepareMainLooper();
        HandlerThread thread = new HandlerThread("serve-emu-tree");
        thread.start();
        try {
            // The shell has no Instrumentation instance. Use the platform
            // connection directly and keep other accessibility services active.
            Object connection = Class.forName("android.app.UiAutomationConnection").getConstructor().newInstance();
            UiAutomation ui = UiAutomation.class
                .getConstructor(Looper.class, Class.forName("android.app.IUiAutomationConnection"))
                .newInstance(thread.getLooper(), connection);
            UiAutomation.class.getMethod("connect", int.class)
                .invoke(ui, UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
            try {
                new TreeReader().serve(ui);
            } finally {
                UiAutomation.class.getMethod("disconnect").invoke(ui);
            }
        } catch (Exception | LinkageError unavailable) {
            // Closing stdout signals the host to switch to the CLI dump.
            // Never include UI content in diagnostic output.
        } finally {
            thread.quit();
        }
    }
}
