package dev.serveemu.demo;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Bundle;
import android.view.View;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

/** A deliberately broken, offline checkout fixture, not a real checkout. */
public final class CheckoutActivity extends Activity {
    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setStatusBarColor(Color.rgb(25, 36, 59));
        getWindow().setNavigationBarColor(Color.rgb(25, 36, 59));

        LinearLayout screen = new LinearLayout(this);
        screen.setOrientation(LinearLayout.VERTICAL);
        screen.setBackgroundColor(Color.rgb(239, 244, 252));
        screen.setPadding(dp(24), dp(32), dp(24), dp(24));

        TextView label = text("SERVE-EMU  /  QA FIXTURE", 12);
        screen.addView(label);
        TextView title = text("Checkout", 34);
        title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        title.setPadding(0, dp(8), 0, 0);
        screen.addView(title);
        TextView subtitle = text("Review your order", 18);
        subtitle.setPadding(0, dp(4), 0, dp(20));
        screen.addView(subtitle);

        FrameLayout card = new FrameLayout(this);
        card.setBackgroundColor(Color.WHITE);
        card.setClipChildren(true);
        screen.addView(card, new LinearLayout.LayoutParams(-1, dp(104)));

        TextView total = text("Order total\n£24.00", 18);
        FrameLayout.LayoutParams totalPosition = new FrameLayout.LayoutParams(dp(140), -2);
        totalPosition.leftMargin = dp(16);
        totalPosition.topMargin = dp(24);
        card.addView(total, totalPosition);

        // Intentional bug: a two-column desktop position on every screen width.
        // The whole button fits at >= 580dp; it is off-screen on a typical phone.
        Button next = new Button(this);
        next.setText("Continue");
        next.setAllCaps(false);
        FrameLayout.LayoutParams nextPosition = new FrameLayout.LayoutParams(dp(120), dp(52));
        nextPosition.leftMargin = dp(412);
        nextPosition.topMargin = dp(22);
        card.addView(next, nextPosition);
        next.setOnClickListener(v -> subtitle.setText("Demo complete. No order was placed."));

        View spacer = new View(this);
        screen.addView(spacer, new LinearLayout.LayoutParams(-1, dp(20)));
        screen.addView(text("Sample data only. No network requests or payments.", 14));
        setContentView(screen);
    }

    private TextView text(String value, int size) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(size);
        view.setTextColor(Color.rgb(25, 36, 59));
        return view;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
