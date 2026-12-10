package io.github.annonywolfroda.ask.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews
import io.github.annonywolfroda.ask.R
import io.github.annonywolfroda.ask.data.AskApiClient
import io.github.annonywolfroda.ask.data.ConfigPrefs
import io.github.annonywolfroda.ask.data.StatusParser
import io.github.annonywolfroda.ask.data.WidgetFormatter
import io.github.annonywolfroda.ask.ui.MainActivity
import java.util.concurrent.Executors

class QuotaWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        updateAll(context, appWidgetManager, appWidgetIds)
    }

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        if (intent.action == ACTION_WIDGET_REFRESH) {
            executor.execute {
                try {
                    AskApiClient(ConfigPrefs(context)).fetchStatus()
                } catch (_: Exception) {
                }
                val mgr = AppWidgetManager.getInstance(context)
                val ids = mgr.getAppWidgetIds(ComponentName(context, QuotaWidgetProvider::class.java))
                updateAll(context, mgr, ids)
            }
        }
    }

    companion object {
        const val ACTION_WIDGET_REFRESH = "io.github.annonywolfroda.ask.WIDGET_REFRESH"
        private val executor = Executors.newSingleThreadExecutor()

        fun refreshAll(context: Context) {
            val mgr = AppWidgetManager.getInstance(context)
            val ids = mgr.getAppWidgetIds(ComponentName(context, QuotaWidgetProvider::class.java))
            if (ids.isNotEmpty()) {
                updateAll(context, mgr, ids)
            }
        }

        private fun updateAll(context: Context, mgr: AppWidgetManager, ids: IntArray) {
            val prefs = ConfigPrefs(context)
            val cached = prefs.cachedStatusJson
            val summary = if (!cached.isNullOrBlank()) {
                try {
                    val status = StatusParser.parseDaemonStatus(cached)
                    WidgetFormatter.formatQuotaWidgetSummary(status)
                } catch (_: Exception) {
                    "Cached state unreadable"
                }
            } else {
                "Open ASK to connect"
            }

            val openIntent = PendingIntent.getActivity(
                context,
                10,
                Intent(context, MainActivity::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val refreshIntent = PendingIntent.getBroadcast(
                context,
                11,
                Intent(context, QuotaWidgetProvider::class.java).setAction(ACTION_WIDGET_REFRESH),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )

            for (id in ids) {
                val views = RemoteViews(context.packageName, R.layout.widget_quota)
                views.setTextViewText(R.id.widget_quota_lines, summary)
                views.setOnClickPendingIntent(R.id.widget_quota_root, openIntent)
                views.setOnClickPendingIntent(R.id.widget_quota_refresh, refreshIntent)
                mgr.updateAppWidget(id, views)
            }
        }
    }
}
