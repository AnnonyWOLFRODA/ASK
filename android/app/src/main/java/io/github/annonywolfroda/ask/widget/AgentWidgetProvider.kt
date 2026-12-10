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
import io.github.annonywolfroda.ask.service.NotificationActionReceiver
import io.github.annonywolfroda.ask.ui.MainActivity
import java.util.concurrent.Executors

class AgentWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        updateAll(context, appWidgetManager, appWidgetIds)
    }

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        if (intent.action == QuotaWidgetProvider.ACTION_WIDGET_REFRESH) {
            executor.execute {
                try {
                    AskApiClient(ConfigPrefs(context)).fetchStatus()
                } catch (_: Exception) {
                }
                refreshAll(context)
            }
        }
    }

    companion object {
        private val executor = Executors.newSingleThreadExecutor()

        fun refreshAll(context: Context) {
            val mgr = AppWidgetManager.getInstance(context)
            val ids = mgr.getAppWidgetIds(ComponentName(context, AgentWidgetProvider::class.java))
            if (ids.isNotEmpty()) {
                updateAll(context, mgr, ids)
            }
        }

        private fun updateAll(context: Context, mgr: AppWidgetManager, ids: IntArray) {
            val prefs = ConfigPrefs(context)
            val cached = prefs.cachedStatusJson
            var body = "Open ASK to connect"
            var locksLabel = "0 locks"
            var topAgentId: String? = null

            if (!cached.isNullOrBlank()) {
                try {
                    val status = StatusParser.parseDaemonStatus(cached)
                    body = WidgetFormatter.formatAgentWidgetBody(status)
                    locksLabel = "${status.locks.size} lock(s)"
                    topAgentId = status.agents.firstOrNull { it.status != "completed" && it.status != "stopped" }?.id
                } catch (_: Exception) {
                    body = "Cached state unreadable"
                }
            }

            val openIntent = PendingIntent.getActivity(
                context,
                20,
                Intent(context, MainActivity::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val refreshIntent = PendingIntent.getBroadcast(
                context,
                21,
                Intent(context, AgentWidgetProvider::class.java).setAction(QuotaWidgetProvider.ACTION_WIDGET_REFRESH),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val stopIntent = PendingIntent.getBroadcast(
                context,
                22,
                Intent(context, NotificationActionReceiver::class.java)
                    .setAction(NotificationActionReceiver.ACTION_STOP_AGENT)
                    .putExtra(NotificationActionReceiver.EXTRA_AGENT_ID, topAgentId ?: ""),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )

            for (id in ids) {
                val views = RemoteViews(context.packageName, R.layout.widget_agent)
                views.setTextViewText(R.id.widget_agent_body, body)
                views.setTextViewText(R.id.widget_agent_locks, locksLabel)
                views.setOnClickPendingIntent(R.id.widget_agent_root, openIntent)
                views.setOnClickPendingIntent(R.id.widget_btn_refresh, refreshIntent)
                views.setOnClickPendingIntent(R.id.widget_btn_stop, stopIntent)
                mgr.updateAppWidget(id, views)
            }
        }
    }
}
