package io.github.annonywolfroda.ask.service

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkRequest
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import io.github.annonywolfroda.ask.data.AskApiClient
import io.github.annonywolfroda.ask.data.AskErrorClassifier
import io.github.annonywolfroda.ask.data.ConfigPrefs
import io.github.annonywolfroda.ask.ui.MainActivity
import io.github.annonywolfroda.ask.widget.AgentWidgetProvider
import io.github.annonywolfroda.ask.widget.QuotaWidgetProvider
import org.json.JSONObject
import java.util.Calendar
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.min

class SupervisionService : Service() {
    private val running = AtomicBoolean(false)
    private var workerThread: Thread? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    override fun onCreate() {
        super.onCreate()
        ensureNotificationChannels(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val prefs = ConfigPrefs(this)
        var configChanged = false
        intent?.getStringExtra(EXTRA_DAEMON_URL)?.takeIf { it.isNotBlank() }?.let {
            if (prefs.daemonUrl != it.trim().trimEnd('/')) configChanged = true
            prefs.daemonUrl = it
        }
        intent?.getStringExtra(EXTRA_DAEMON_TOKEN)?.let {
            if (prefs.daemonToken != it.trim()) configChanged = true
            prefs.daemonToken = it
        }

        if (running.compareAndSet(false, true)) {
            val openAppIntent = PendingIntent.getActivity(
                this,
                0,
                Intent(this, MainActivity::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val ongoing = NotificationCompat.Builder(this, CHANNEL_SERVICE)
                .setContentTitle("ASK Supervision Active")
                .setContentText("Monitoring missions, decisions, quotas & agents")
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentIntent(openAppIntent)
                .setOngoing(true)
                .build()
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(1, ongoing, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
                } else {
                    startForeground(1, ongoing)
                }
            } catch (_: Exception) {
                startForeground(1, ongoing)
            }

            registerNetworkRecoveryCallback()
            workerThread = Thread { runLoop() }.apply { start() }
        } else if (configChanged || intent?.action == ACTION_RELOAD_CONFIG) {
            // Wake active SSE loop immediately so updated pairing URL/token takes effect without delay
            workerThread?.interrupt()
        }
        return START_STICKY
    }

    /** Immediately wakes the SSE reconnection loop when Android switches Wi-Fi / 4G / WireGuard. */
    private fun registerNetworkRecoveryCallback() {
        try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val cb = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    workerThread?.interrupt()
                }
            }
            cm.registerNetworkCallback(NetworkRequest.Builder().build(), cb)
            networkCallback = cb
        } catch (_: Exception) {
            /* best effort */
        }
    }

    private fun broadcastLocalUpdate() {
        sendBroadcast(Intent(ACTION_LOCAL_STATUS_UPDATED).setPackage(packageName))
    }

    private fun runLoop() {
        val prefs = ConfigPrefs(this)
        val client = AskApiClient(prefs)
        var backoffMs = 2000L
        while (running.get()) {
            try {
                client.fetchStatus()
                prefs.lastSseError = null
                backoffMs = 2000L
                QuotaWidgetProvider.refreshAll(this)
                AgentWidgetProvider.refreshAll(this)
                broadcastLocalUpdate()

                client.streamSseEvents(
                    onEvent = { event, data ->
                        prefs.lastSseError = null
                        if (event == "status_updated") {
                            prefs.cachedStatusJson = data
                            prefs.lastSyncEpochMs = System.currentTimeMillis()
                            QuotaWidgetProvider.refreshAll(this)
                            AgentWidgetProvider.refreshAll(this)
                            broadcastLocalUpdate()
                        } else if (
                            event == "agent_event" ||
                            event == "lock_event" ||
                            event == "mission_updated" ||
                            event == "approval_requested" ||
                            event == "approval_decided"
                        ) {
                            try {
                                client.fetchStatus()
                                QuotaWidgetProvider.refreshAll(this)
                                AgentWidgetProvider.refreshAll(this)
                                broadcastLocalUpdate()
                            } catch (_: Exception) {
                            }
                        } else if (event == "notification") {
                            handleIncomingNotification(prefs, data)
                        }
                    },
                    isRunning = { running.get() },
                )
            } catch (err: Exception) {
                prefs.lastSseError = AskErrorClassifier.formatForUser(err)
                broadcastLocalUpdate()
                try {
                    Thread.sleep(backoffMs)
                } catch (_: InterruptedException) {
                    // Network callback or pairing update woke us up for fast reconnect — reset backoff
                    if (!running.get()) break
                    backoffMs = 2000L
                    continue
                }
                backoffMs = min(30_000L, backoffMs * 2)
            }
        }
    }

    private fun handleIncomingNotification(prefs: ConfigPrefs, rawJson: String) {
        try {
            val n = JSONObject(rawJson)
            val kind = n.optString("kind")
            val severity = n.optString("severity", "info")
            val title = n.optString("title", "ASK Alert")
            val message = n.optString("message", "")
            val payload = n.optJSONObject("payload")
            val recipient = n.optString("recipient", payload?.optString("recipient", "human") ?: "human")
            val deliverToUser = when {
                n.has("deliverToUser") -> n.optBoolean("deliverToUser", true)
                payload != null && payload.has("deliverToUser") -> payload.optBoolean("deliverToUser", true)
                else -> true
            }

            // Hierarchical routing invariant: NEVER wake the human on Android for internal
            // orchestrator/agent-only requests or policy-suppressed events.
            if (recipient != "human" || !deliverToUser || kind == "internal_decision") {
                return
            }

            if (severity == "warning" && !prefs.notifyMinorWarnings) {
                return
            }
            if (severity != "critical" && isQuietHours(prefs)) {
                return
            }

            val channel = when (kind) {
                "intervention_required", "unrecoverable_blocker" -> CHANNEL_INTERVENTION
                "lock_conflict" -> CHANNEL_LOCKS
                else -> CHANNEL_QUOTA
            }
            val dedupKey = n.optString("dedupKey", "")
            val notifId = if (dedupKey.isNotBlank()) {
                (dedupKey.hashCode() and 0x7fffffff) % 90000 + 100
            } else {
                (System.currentTimeMillis() % 100000).toInt() + 100
            }
            val builder = NotificationCompat.Builder(this, channel)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle(title)
                .setContentText(message)
                .setStyle(NotificationCompat.BigTextStyle().bigText(message))
                .setAutoCancel(true)
                .setPriority(if (severity == "critical" || severity == "error") NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)

            val agentId = payload?.optString("agentId", "") ?: ""
            if (kind == "intervention_required" && agentId.isNotBlank()) {
                val approveIntent = PendingIntent.getBroadcast(
                    this,
                    notifId + 1,
                    Intent(this, NotificationActionReceiver::class.java)
                        .setAction(NotificationActionReceiver.ACTION_APPROVE)
                        .putExtra(NotificationActionReceiver.EXTRA_AGENT_ID, agentId)
                        .putExtra(NotificationActionReceiver.EXTRA_NOTIF_ID, notifId),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                val rejectIntent = PendingIntent.getBroadcast(
                    this,
                    notifId + 2,
                    Intent(this, NotificationActionReceiver::class.java)
                        .setAction(NotificationActionReceiver.ACTION_REJECT)
                        .putExtra(NotificationActionReceiver.EXTRA_AGENT_ID, agentId)
                        .putExtra(NotificationActionReceiver.EXTRA_NOTIF_ID, notifId),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                builder.addAction(android.R.drawable.ic_input_add, "Approve", approveIntent)
                builder.addAction(android.R.drawable.ic_delete, "Reject", rejectIntent)
            }

            val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            mgr.notify(notifId, builder.build())
        } catch (_: Exception) {
        }
    }

    private fun isQuietHours(prefs: ConfigPrefs): Boolean {
        val start = prefs.quietHoursStart
        val end = prefs.quietHoursEnd
        if (start < 0 || end < 0 || start == end) return false
        val hour = Calendar.getInstance().get(Calendar.HOUR_OF_DAY)
        return if (start < end) hour in start until end else (hour >= start || hour < end)
    }

    override fun onDestroy() {
        running.set(false)
        workerThread?.interrupt()
        networkCallback?.let { cb ->
            try {
                val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
                cm.unregisterNetworkCallback(cb)
            } catch (_: Exception) {
            }
        }
        networkCallback = null
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        const val ACTION_LOCAL_STATUS_UPDATED = "io.github.annonywolfroda.ask.LOCAL_STATUS_UPDATED"
        const val ACTION_RELOAD_CONFIG = "io.github.annonywolfroda.ask.RELOAD_CONFIG"
        const val EXTRA_DAEMON_URL = "daemon_url"
        const val EXTRA_DAEMON_TOKEN = "daemon_token"
        const val CHANNEL_SERVICE = "ask_service"
        const val CHANNEL_INTERVENTION = "ask_intervention"
        const val CHANNEL_QUOTA = "ask_quota"
        const val CHANNEL_LOCKS = "ask_locks"

        fun ensureNotificationChannels(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val mgr = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            mgr.createNotificationChannel(
                NotificationChannel(CHANNEL_SERVICE, "ASK Background Supervision", NotificationManager.IMPORTANCE_LOW)
            )
            mgr.createNotificationChannel(
                NotificationChannel(CHANNEL_INTERVENTION, "ASK Human Arbitration & Blockers", NotificationManager.IMPORTANCE_HIGH)
            )
            mgr.createNotificationChannel(
                NotificationChannel(CHANNEL_QUOTA, "ASK Quotas & Mission Status", NotificationManager.IMPORTANCE_DEFAULT)
            )
            mgr.createNotificationChannel(
                NotificationChannel(CHANNEL_LOCKS, "ASK Lock Conflicts", NotificationManager.IMPORTANCE_DEFAULT)
            )
        }
    }
}
