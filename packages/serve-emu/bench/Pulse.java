package dev.serveemu.bench;

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.view.MotionEvent;
import android.view.View;

/** One color transition per press. No animations, network, timers or storage. */
public final class Pulse extends Activity {
    private boolean green;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        View view = new View(this);
        view.setBackgroundColor(Color.RED);
        view.setOnTouchListener((v, event) -> {
            if (event.getActionMasked() == MotionEvent.ACTION_DOWN) {
                green = !green;
                v.setBackgroundColor(green ? Color.GREEN : Color.RED);
            }
            return true;
        });
        setContentView(view);
    }
}
