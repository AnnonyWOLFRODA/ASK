package io.github.annonywolfroda.ask.ui

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import io.github.annonywolfroda.ask.R
import io.github.annonywolfroda.ask.data.AskApiClient
import io.github.annonywolfroda.ask.data.ConfigPrefs
import io.github.annonywolfroda.ask.data.DaemonStatusModel
import io.github.annonywolfroda.ask.data.StatusParser
import io.github.annonywolfroda.ask.data.WidgetFormatter
import io.github.annonywolfroda.ask.service.SupervisionService
import io.github.annonywolfroda.ask.widget.AgentWidgetProvider
import io.github.annonywolfroda.ask.widget.QuotaWidgetProvider
import java.util.concurrent.Executors
import kotlin.math.roundToInt

class MainActivity : AppCompatActivity() {
    private lateinit var prefs: ConfigPrefs
    private lateinit var api: AskApiClient
    private val executor = Executors.newSingleThreadExecutor()

    private lateinit var txtConnectionStatus: TextView
    private lateinit var editDaemonUrl: EditText
    private lateinit var editDaemonToken: EditText
    private lateinit var containerQuotas: LinearLayout
    private lateinit var containerAgents: LinearLayout
    private lateinit var containerLocks: LinearLayout
    private lateinit var containerKanban: LinearLayout
    private lateinit var containerNotifications: LinearLayout

    private val statusReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            prefs.cachedStatusJson?.let { cached ->
                try {
                    renderStatus(StatusParser.parseDaemonStatus(cached), isCached = false)
                } catch (_: Exception) {
                }
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        prefs = ConfigPrefs(this)
        intent?.getStringExtra(SupervisionService.EXTRA_DAEMON_URL)?.takeIf { it.isNotBlank() }?.let {
            prefs.daemonUrl = it
        }
        intent?.getStringExtra(SupervisionService.EXTRA_DAEMON_TOKEN)?.let {
            prefs.daemonToken = it
        }
        api = AskApiClient(prefs)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1001)
            }
        }

        txtConnectionStatus = findViewById(R.id.txtConnectionStatus)
        editDaemonUrl = findViewById(R.id.editDaemonUrl)
        editDaemonToken = findViewById(R.id.editDaemonToken)
        containerQuotas = findViewById(R.id.containerQuotas)
        containerAgents = findViewById(R.id.containerAgents)
        containerLocks = findViewById(R.id.containerLocks)
        containerKanban = findViewById(R.id.containerKanban)
        containerNotifications = findViewById(R.id.containerNotifications)

        editDaemonUrl.setText(prefs.daemonUrl)
        editDaemonToken.setText(prefs.daemonToken)

        findViewById<Button>(R.id.btnConnect).setOnClickListener {
            prefs.daemonUrl = editDaemonUrl.text.toString()
            prefs.daemonToken = editDaemonToken.text.toString()
            syncNow()
        }

        findViewById<Button>(R.id.btnToggleService).setOnClickListener {
            val svcIntent = Intent(this, SupervisionService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(svcIntent)
            } else {
                startService(svcIntent)
            }
            txtConnectionStatus.text = "Background SSE supervision started"
        }

        // Render cached state immediately, then pull live data
        prefs.cachedStatusJson?.let { cached ->
            try {
                renderStatus(StatusParser.parseDaemonStatus(cached), isCached = true)
            } catch (_: Exception) {
            }
        }
        syncNow()
    }

    override fun onStart() {
        super.onStart()
        ContextCompat.registerReceiver(
            this,
            statusReceiver,
            IntentFilter(SupervisionService.ACTION_LOCAL_STATUS_UPDATED),
            ContextCompat.RECEIVER_NOT_EXPORTED,
        )
    }

    override fun onStop() {
        unregisterReceiver(statusReceiver)
        super.onStop()
    }

    private fun syncNow() {
        txtConnectionStatus.text = "Syncing with ${prefs.daemonUrl}..."
        executor.execute {
            try {
                val status = api.fetchStatus()
                runOnUiThread {
                    renderStatus(status, isCached = false)
                    QuotaWidgetProvider.refreshAll(this)
                    AgentWidgetProvider.refreshAll(this)
                }
            } catch (err: Exception) {
                runOnUiThread {
                    txtConnectionStatus.text = "Offline / unreachable: ${err.message}"
                }
            }
        }
    }

    private fun runRemoteAction(work: () -> Unit) {
        executor.execute {
            try {
                work()
                val status = api.fetchStatus()
                runOnUiThread {
                    renderStatus(status, isCached = false)
                    QuotaWidgetProvider.refreshAll(this)
                    AgentWidgetProvider.refreshAll(this)
                }
            } catch (err: Exception) {
                runOnUiThread {
                    txtConnectionStatus.text = "Action failed: ${err.message}"
                }
            }
        }
    }

    private fun makeCard(): LinearLayout {
        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundResource(R.drawable.bg_card)
            setPadding(28, 24, 28, 24)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { bottomMargin = 20 }
        }
    }

    private fun makeLabel(text: String, colorHex: String = "#F1F5F9", sizeSp: Float = 13f): TextView {
        return TextView(this).apply {
            this.text = text
            setTextColor(Color.parseColor(colorHex))
            textSize = sizeSp
        }
    }

    private fun renderStatus(status: DaemonStatusModel, isCached: Boolean) {
        val aggStr = status.aggregatePercent?.let { "Combined ${it.roundToInt()}%" } ?: "No active quotas"
        txtConnectionStatus.text = "${if (isCached) "[Cached] " else "Connected · "}v${status.version} · $aggStr"

        // 1. Quotas
        containerQuotas.removeAllViews()
        val activeProviders = status.providers.filter { it.active }
        if (activeProviders.isEmpty()) {
            containerQuotas.addView(makeLabel("No active providers detected.", "#94A3B8", 12f))
        } else {
            for (p in activeProviders) {
                val card = makeCard()
                val title = if (p.plan != null) "${p.label} · ${p.plan}" else p.label
                card.addView(makeLabel(title, "#F1F5F9", 14f))
                for (w in p.windows.filter { !it.secondary }) {
                    val reset = WidgetFormatter.formatCountdown(w.resetsAtIso)
                    val burn = w.burnRatePerHour?.let { " · ${it.roundToInt()}%/h" } ?: ""
                    val warn = if (w.willExhaustBeforeReset) " ⚠ exhausts early" else ""
                    card.addView(
                        makeLabel(
                            "${w.label}: ${w.percent.roundToInt()}% (reset $reset)$burn$warn",
                            "#94A3B8",
                            12f,
                        )
                    )
                    val bar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
                        max = 100
                        progress = w.percent.roundToInt().coerceIn(0, 100)
                    }
                    card.addView(bar)
                }
                containerQuotas.addView(card)
            }
        }

        // 2. Agents
        containerAgents.removeAllViews()
        if (status.agents.isEmpty()) {
            containerAgents.addView(makeLabel("No active AI agents.", "#94A3B8", 12f))
        } else {
            for (a in status.agents) {
                val card = makeCard()
                card.addView(makeLabel("${a.name} [${a.status}]", "#F1F5F9", 14f))
                card.addView(makeLabel("${a.provider} · ${a.currentTask}", "#94A3B8", 12f))
                val btnRow = LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    setPadding(0, 12, 0, 0)
                }
                if (a.pendingApproval != null && a.pendingApproval.decision == null) {
                    card.addView(makeLabel("⏸ ${a.pendingApproval.prompt}", "#FFD93D", 12f))
                    btnRow.addView(Button(this).apply {
                        text = "Approve"
                        setOnClickListener { runRemoteAction { api.agentAction(a.id, "approve") } }
                    })
                    btnRow.addView(Button(this).apply {
                        text = "Reject"
                        setOnClickListener { runRemoteAction { api.agentAction(a.id, "reject") } }
                    })
                } else if (a.status != "completed" && a.status != "stopped") {
                    btnRow.addView(Button(this).apply {
                        text = "Pause"
                        setOnClickListener { runRemoteAction { api.agentAction(a.id, "pause") } }
                    })
                    btnRow.addView(Button(this).apply {
                        text = "Stop"
                        setOnClickListener { runRemoteAction { api.agentAction(a.id, "stop") } }
                    })
                }
                if (btnRow.childCount > 0) card.addView(btnRow)
                containerAgents.addView(card)
            }
        }

        // 3. Locks
        containerLocks.removeAllViews()
        if (status.locks.isEmpty()) {
            containerLocks.addView(makeLabel("No active locks.", "#94A3B8", 12f))
        } else {
            for (l in status.locks) {
                val card = makeCard()
                card.addView(makeLabel("${l.path} (#${l.fencingToken})", "#F1F5F9", 13f))
                card.addView(makeLabel("Holder: ${l.agentName} · ${l.reason}", "#94A3B8", 12f))
                card.addView(Button(this).apply {
                    text = "Force Release"
                    setOnClickListener { runRemoteAction { api.forceReleaseLock(l.path) } }
                })
                containerLocks.addView(card)
            }
        }

        // 4. Kanban
        containerKanban.removeAllViews()
        if (status.kanbanTasks.isEmpty()) {
            containerKanban.addView(makeLabel("No Kanban tasks synced.", "#94A3B8", 12f))
        } else {
            for (t in status.kanbanTasks.take(10)) {
                val card = makeCard()
                card.addView(makeLabel("[${t.status}] ${t.id}: ${t.title}", "#F1F5F9", 13f))
                val nextStatus = when (t.status) {
                    "todo" -> "in_progress"
                    "in_progress" -> "in_review"
                    "in_review" -> "done"
                    else -> "todo"
                }
                card.addView(Button(this).apply {
                    text = "Move -> $nextStatus"
                    setOnClickListener { runRemoteAction { api.updateTaskStatus(t.id, nextStatus) } }
                })
                containerKanban.addView(card)
            }
        }

        // 5. Notifications
        containerNotifications.removeAllViews()
        if (status.notifications.isEmpty()) {
            containerNotifications.addView(makeLabel("No notifications.", "#94A3B8", 12f))
        } else {
            for (n in status.notifications.take(10)) {
                val card = makeCard()
                card.addView(makeLabel("[${n.severity}] ${n.title}", "#F1F5F9", 13f))
                card.addView(makeLabel(n.message, "#94A3B8", 12f))
                if (!n.acked) {
                    card.addView(Button(this).apply {
                        text = "Acknowledge"
                        setOnClickListener { runRemoteAction { api.ackNotification(n.id) } }
                    })
                }
                containerNotifications.addView(card)
            }
        }
    }
}
