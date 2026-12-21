package dev.serveemu.inbox;

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.view.Gravity;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/** A fixed task list with a reversible action, for the agent HTTP benchmark. */
public final class Inbox extends Activity {
    private boolean approved;

    private TextView row(LinearLayout parent, String label, int size, int color, int background) {
        TextView view = new TextView(this);
        view.setText(label);
        view.setTextSize(size);
        view.setTextColor(color);
        view.setBackgroundColor(background);
        view.setGravity(Gravity.CENTER_VERTICAL);
        view.setPadding(24, 0, 24, 0);
        parent.addView(view, new LinearLayout.LayoutParams(-1, 0, 1));
        return view;
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        list.setPadding(0, 80, 0, 120);
        list.setBackgroundColor(Color.WHITE);
        row(list, "Review queue", 21, Color.WHITE, 0xff203558);
        String[] tasks = {
            "Update the product catalog", "Check the stock count", "Compare delivery dates",
            "Review the purchase order", "Send the shipping labels", "Update the returns policy",
            "Check the support tickets", "Schedule a warehouse visit", "Review the supplier list",
            "Check the invoice totals", "Confirm the next shipment", "Prepare the weekly summary"
        };
        for (int i = 0; i < tasks.length; i++) {
            row(list, (i + 1) + ".  " + tasks[i], 14, 0xff273854, i % 2 == 0 ? Color.WHITE : 0xffedf2f8);
        }
        TextView status = row(list, "Weekly report pending", 16, Color.WHITE, 0xff993512);
        Button action = new Button(this);
        action.setId(android.R.id.button1);
        action.setAllCaps(false);
        action.setText("Approve report");
        action.setOnClickListener(v -> {
            approved = !approved;
            status.setText(approved ? "Weekly report approved" : "Weekly report pending");
            status.setBackgroundColor(approved ? 0xff126741 : 0xff993512);
            action.setText(approved ? "Reopen report" : "Approve report");
        });
        list.addView(action, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(list);
    }
}
