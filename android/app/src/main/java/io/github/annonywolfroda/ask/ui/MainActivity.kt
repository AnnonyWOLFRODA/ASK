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
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import io.github.annonywolfroda.ask.R
import io.github.annonywolfroda.ask.data.AgentSessionModel
import io.github.annonywolfroda.ask.data.AskApiClient
import io.github.annonywolfroda.ask.data.AskErrorClassifier
import io.github.annonywolfroda.ask.data.ConfigPrefs
import io.github.annonywolfroda.ask.data.DaemonStatusModel
import io.github.annonywolfroda.ask.data.MissionModel
import io.github.annonywolfroda.ask.data.PairingParseResult
import io.github.annonywolfroda.ask.data.PairingUriParser
import io.github.annonywolfroda.ask.data.StatusParser
import io.github.annonywolfroda.ask.data.WidgetFormatter
import io.github.annonywolfroda.ask.service.SupervisionService
import io.github.annonywolfroda.ask.widget.AgentWidgetProvider
import io.github.annonywolfroda.ask.widget.QuotaWidgetProvider
import java.util.concurrent.Executors
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.roundToInt

class MainActivity : AppCompatActivity() {
    private lateinit var prefs: ConfigPrefs
    private lateinit var api: AskApiClient
    private val executor = Executors.newSingleThreadExecutor()

    private lateinit var txtConnectionStatus: TextView
    private lateinit var editSearch: EditText
    private lateinit var contentRoot: LinearLayout
    private lateinit var navMissions: Button
    private lateinit var navAgents: Button
    private lateinit var navQuotas: Button
    private lateinit var navBacklog: Button
    private lateinit var navSettings: Button

    private var currentStatus: DaemonStatusModel? = null
    private var currentIsCached: Boolean = true
    private var pairingStatusBanner: String? = null
    private var searchQuery: String = ""
    private var historyPage: Int = 0
    private val expandedMissionIds = mutableSetOf<String>()

    private val statusReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val sseErr = prefs.lastSseError
            if (!sseErr.isNullOrBlank()) {
                txtConnectionStatus.text = sseErr
            }
            prefs.cachedStatusJson?.let { cached ->
                try {
                    currentStatus = StatusParser.parseDaemonStatus(cached)
                    currentIsCached = !sseErr.isNullOrBlank()
                    renderCurrentTab()
                } catch (_: Exception) {
                }
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        setContentView(R.layout.activity_main)

        // Fix Android system status bar & navigation bar overlaps across all API levels / gesture nav
        val rootView = findViewById<View>(R.id.rootContainer)
        val topHeader = findViewById<View>(R.id.topHeader)
        val bottomNav = findViewById<View>(R.id.bottomNavBar)
        val baseTopPad = topHeader.paddingTop
        val baseBottomPad = bottomNav.paddingBottom
        ViewCompat.setOnApplyWindowInsetsListener(rootView) { _, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            topHeader.setPadding(
                topHeader.paddingLeft,
                baseTopPad + bars.top,
                topHeader.paddingRight,
                topHeader.paddingBottom,
            )
            bottomNav.setPadding(
                bottomNav.paddingLeft,
                bottomNav.paddingTop,
                bottomNav.paddingRight,
                baseBottomPad + bars.bottom,
            )
            insets
        }

        prefs = ConfigPrefs(this)
        handleIncomingIntent(intent)
        api = AskApiClient(prefs)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1001)
            }
        }

        txtConnectionStatus = findViewById(R.id.txtConnectionStatus)
        editSearch = findViewById(R.id.editSearch)
        contentRoot = findViewById(R.id.contentRoot)
        navMissions = findViewById(R.id.navMissions)
        navAgents = findViewById(R.id.navAgents)
        navQuotas = findViewById(R.id.navQuotas)
        navBacklog = findViewById(R.id.navBacklog)
        navSettings = findViewById(R.id.navSettings)

        findViewById<Button>(R.id.btnQuickRefresh).setOnClickListener { syncNow() }

        editSearch.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                searchQuery = s?.toString()?.trim()?.lowercase() ?: ""
                renderCurrentTab()
            }
            override fun afterTextChanged(s: Editable?) {}
        })

        navMissions.setOnClickListener { selectTab("missions") }
        navAgents.setOnClickListener { selectTab("agents") }
        navQuotas.setOnClickListener { selectTab("quotas") }
        navBacklog.setOnClickListener { selectTab("backlog") }
        navSettings.setOnClickListener { selectTab("settings") }

        prefs.cachedStatusJson?.let { cached ->
            try {
                currentStatus = StatusParser.parseDaemonStatus(cached)
                currentIsCached = true
            } catch (_: Exception) {
            }
        }
        renderCurrentTab()
        if (pairingStatusBanner != null) {
            txtConnectionStatus.text = pairingStatusBanner
            pairingStatusBanner = null
        } else {
            syncNow()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val ok = handleIncomingIntent(intent)
        if (ok) {
            syncNow()
        } else if (pairingStatusBanner != null) {
            txtConnectionStatus.text = pairingStatusBanner
            pairingStatusBanner = null
        }
    }

    private fun applyPairingUri(raw: String): PairingParseResult {
        val result = PairingUriParser.parseDetailed(raw)
        if (result is PairingParseResult.Success) {
            prefs.daemonUrl = result.data.url
            prefs.daemonToken = result.data.token
            prefs.pairedScopes = result.data.scopes
            prefs.pairedLabel = result.data.label ?: ""
            prefs.lastSseError = null
        }
        return result
    }

    private fun handleIncomingIntent(intent: Intent?): Boolean {
        val dataUri = intent?.dataString
        if (!dataUri.isNullOrBlank() && dataUri.trim().startsWith("ask://")) {
            return when (val res = applyPairingUri(dataUri)) {
                is PairingParseResult.Success -> true
                is PairingParseResult.Error -> {
                    pairingStatusBanner = "Invalid pairing URI: ${res.reason}"
                    false
                }
            }
        }
        intent?.getStringExtra(SupervisionService.EXTRA_DAEMON_URL)?.takeIf { it.isNotBlank() }?.let {
            prefs.daemonUrl = it
        }
        intent?.getStringExtra(SupervisionService.EXTRA_DAEMON_TOKEN)?.let {
            prefs.daemonToken = it
        }
        return true
    }

    private fun selectTab(tab: String) {
        prefs.activeTab = tab
        editSearch.visibility = if (tab == "settings") View.GONE else View.VISIBLE
        renderCurrentTab()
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
                    currentStatus = status
                    currentIsCached = false
                    renderCurrentTab()
                    QuotaWidgetProvider.refreshAll(this)
                    AgentWidgetProvider.refreshAll(this)
                }
            } catch (err: Exception) {
                runOnUiThread {
                    val age = if (prefs.lastSyncEpochMs > 0) {
                        " · last ok ${WidgetFormatter.formatFreshness(System.currentTimeMillis() - prefs.lastSyncEpochMs)}"
                    } else ""
                    txtConnectionStatus.text = "${AskErrorClassifier.formatForUser(err)}$age"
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
                    currentStatus = status
                    currentIsCached = false
                    renderCurrentTab()
                    QuotaWidgetProvider.refreshAll(this)
                    AgentWidgetProvider.refreshAll(this)
                }
            } catch (err: Exception) {
                runOnUiThread {
                    txtConnectionStatus.text = "Action failed: ${AskErrorClassifier.formatForUser(err)}"
                }
            }
        }
    }

    private fun makeCard(borderHighlight: Boolean = false): LinearLayout {
        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundResource(R.drawable.bg_card)
            setPadding(26, 22, 26, 22)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { bottomMargin = 18 }
            if (borderHighlight) {
                setBackgroundColor(Color.parseColor("#2A2414"))
            }
        }
    }

    private fun makeLabel(text: String, colorHex: String = "#F1F5F9", sizeSp: Float = 13f, bold: Boolean = false): TextView {
        return TextView(this).apply {
            this.text = text
            setTextColor(Color.parseColor(colorHex))
            textSize = sizeSp
            if (bold) setTypeface(typeface, android.graphics.Typeface.BOLD)
            setPadding(0, 2, 0, 2)
        }
    }

    private fun addCollapsibleSection(
        key: String,
        title: String,
        defaultCollapsed: Boolean = false,
        builder: (LinearLayout) -> Unit,
    ) {
        val collapsed = prefs.isSectionCollapsed(key, defaultCollapsed)
        val header = TextView(this).apply {
            text = "${if (collapsed) "▸" else "▾"}  $title"
            setTextColor(Color.parseColor("#60A5FA"))
            textSize = 12f
            setTypeface(typeface, android.graphics.Typeface.BOLD)
            setPadding(4, 18, 4, 10)
            setOnClickListener {
                prefs.setSectionCollapsed(key, !collapsed)
                renderCurrentTab()
            }
        }
        contentRoot.addView(header)
        if (!collapsed) {
            val container = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
            builder(container)
            contentRoot.addView(container)
        }
    }

    private fun updateNavHighlights(status: DaemonStatusModel?) {
        val active = prefs.activeTab
        val pendingDecisions = status?.approvals?.count { it.status == "pending" && it.requestRecipient == "human" } ?: 0
        val activeAgents = status?.agentSummary?.active ?: 0
        navMissions.text = if (pendingDecisions > 0) "Missions ($pendingDecisions⚠)" else "Missions"
        navAgents.text = "Agents ($activeAgents)"

        val pairs = listOf(
            "missions" to navMissions,
            "agents" to navAgents,
            "quotas" to navQuotas,
            "backlog" to navBacklog,
            "settings" to navSettings,
        )
        for ((key, btn) in pairs) {
            btn.alpha = if (key == active) 1.0f else 0.58f
        }
    }

    private fun renderCurrentTab() {
        val status = currentStatus
        updateNavHighlights(status)
        editSearch.visibility = if (prefs.activeTab == "settings") View.GONE else View.VISIBLE

        if (status != null) {
            val freshness = if (prefs.lastSyncEpochMs > 0) {
                WidgetFormatter.formatFreshness(System.currentTimeMillis() - prefs.lastSyncEpochMs)
            } else WidgetFormatter.formatFreshness(status.dataAgeMs)
            val scopesTxt = if (status.authScopes.isNotEmpty()) " · scopes[${status.authScopes.joinToString(",")}]" else ""
            txtConnectionStatus.text =
                "${if (currentIsCached) "[Cached] " else "Live · "}v${status.version} · Fresh $freshness$scopesTxt"
        }

        contentRoot.removeAllViews()
        when (prefs.activeTab) {
            "agents" -> renderAgentsTab(status)
            "quotas" -> renderQuotasTab(status)
            "backlog" -> renderBacklogTab(status)
            "settings" -> renderSettingsTab(status)
            else -> renderMissionsTab(status)
        }
    }

    // =========================================================================
    // TAB 1: MISSIONS & HUMAN DECISIONS (Mission-First Hierarchy #1 and #2)
    // =========================================================================
    private fun renderMissionsTab(status: DaemonStatusModel?) {
        if (status == null) {
            contentRoot.addView(makeLabel("Waiting for daemon status. Configure URL/token in Config tab.", "#94A3B8", 13f))
            return
        }

        val humanPending = status.approvals.filter {
            it.status == "pending" && it.requestRecipient == "human" &&
                (searchQuery.isEmpty() || "${it.title} ${it.prompt} ${it.missionId} ${it.exactAction}".lowercase().contains(searchQuery))
        }

        addCollapsibleSection("decisions", "1. HUMAN DECISIONS REQUIRED (${humanPending.size})", defaultCollapsed = false) { box ->
            if (humanPending.isEmpty()) {
                box.addView(makeLabel("No human arbitration needed right now.", "#94A3B8", 12f))
            } else {
                for (ap in humanPending) {
                    val card = makeCard(borderHighlight = true)
                    card.addView(makeLabel("⚠ ${ap.title}", "#FFD93D", 14f, bold = true))
                    card.addView(makeLabel("Action: ${ap.exactAction ?: ap.kind} · Authority: ${ap.decidingAuthority} · Env: ${ap.environment ?: "local"}", "#94A3B8", 11f))
                    card.addView(makeLabel(ap.prompt, "#F1F5F9", 13f))
                    ap.justification?.let { card.addView(makeLabel("Why: $it", "#CBD5E1", 12f)) }
                    if (ap.repo != null || ap.branch != null) {
                        card.addView(makeLabel("Scope: ${ap.repo ?: ""} ${ap.branch ?: ""}${ap.targetBranch?.let { " -> $it" } ?: ""}", "#94A3B8", 11f))
                    }
                    if (ap.risksAndConsequences.isNotEmpty()) {
                        card.addView(makeLabel("Risks: ${ap.risksAndConsequences.joinToString(" · ")}", "#FCA5A5", 11f))
                    }
                    if (ap.acceptEffect != null || ap.rejectEffect != null) {
                        card.addView(makeLabel("Accept: ${ap.acceptEffect ?: "Proceeds"} | Reject: ${ap.rejectEffect ?: "Cancels"}", "#94A3B8", 11f))
                    }
                    val row = LinearLayout(this).apply {
                        orientation = LinearLayout.HORIZONTAL
                        setPadding(0, 12, 0, 0)
                    }
                    row.addView(Button(this).apply {
                        text = "Approve Once"
                        setOnClickListener { runRemoteAction { api.decideApproval(ap.id, "approved", false) } }
                    })
                    if (ap.canPersistAsMandate) {
                        row.addView(Button(this).apply {
                            text = "Approve + Mandate"
                            setOnClickListener { runRemoteAction { api.decideApproval(ap.id, "approved", true) } }
                        })
                    }
                    row.addView(Button(this).apply {
                        text = "Reject"
                        setOnClickListener { runRemoteAction { api.decideApproval(ap.id, "rejected", false) } }
                    })
                    card.addView(row)
                    box.addView(card)
                }
            }
        }

        val isMissionActive: (MissionModel) -> Boolean = { m ->
            m.status == "running" || m.status == "waiting_approval" || m.status == "paused" || m.status == "failed" || m.status == "draft"
        }
        val filteredMissions = status.missions.filter {
            searchQuery.isEmpty() || "${it.id} ${it.title} ${it.objective} ${it.status}".lowercase().contains(searchQuery)
        }
        val activeMissions = filteredMissions.filter(isMissionActive)
        val closedMissions = filteredMissions.filter { !isMissionActive(it) }

        addCollapsibleSection("active_missions", "2. ACTIVE & BLOCKED MISSIONS (${activeMissions.size})", defaultCollapsed = false) { box ->
            if (activeMissions.isEmpty()) {
                box.addView(makeLabel("No active or blocked missions.", "#94A3B8", 12f))
            } else {
                for (m in activeMissions) {
                    box.addView(buildMissionCard(m))
                }
            }
        }

        addCollapsibleSection("closed_missions", "HISTORY: COMPLETED & CLOSED MISSIONS (${closedMissions.size})", defaultCollapsed = true) { box ->
            if (closedMissions.isEmpty()) {
                box.addView(makeLabel("No completed or closed missions yet.", "#94A3B8", 12f))
            } else {
                for (m in closedMissions.take(20)) {
                    box.addView(buildMissionCard(m))
                }
            }
        }
    }

    private fun buildMissionCard(m: MissionModel): LinearLayout {
        val card = makeCard()
        val doneCount = m.tasks.count { it.status == "completed" }
        val pct = if (m.tasks.isNotEmpty()) (doneCount * 100) / m.tasks.size else 0
        card.addView(makeLabel("${m.title} [${m.status}/${m.stage}]", "#F1F5F9", 14f, bold = true))
        card.addView(makeLabel("${m.id} · $doneCount/${m.tasks.size} tasks · ${m.objective.take(120)}", "#94A3B8", 12f))
        card.addView(ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progress = pct
        })

        val expanded = expandedMissionIds.contains(m.id)
        val actions = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, 10, 0, 0)
        }
        actions.addView(Button(this).apply {
            text = if (expanded) "Hide DAG" else "Inspect DAG (${m.tasks.size})"
            setOnClickListener {
                if (expanded) expandedMissionIds.remove(m.id) else expandedMissionIds.add(m.id)
                renderCurrentTab()
            }
        })
        if (m.status == "running") {
            actions.addView(Button(this).apply {
                text = "Pause"
                setOnClickListener { runRemoteAction { api.missionAction(m.id, "pause") } }
            })
        } else if (m.status == "paused" || m.status == "waiting_approval" || m.status == "failed") {
            actions.addView(Button(this).apply {
                text = "Resume"
                setOnClickListener { runRemoteAction { api.missionAction(m.id, "resume") } }
            })
        }
        if (m.status != "completed" && m.status != "abandoned" && m.status != "superseded" && m.status != "partial_complete") {
            actions.addView(Button(this).apply {
                text = "Close"
                setOnClickListener { runRemoteAction { api.closeMission(m.id, if (doneCount > 0) "partial_complete" else "abandoned") } }
            })
        }
        card.addView(actions)

        if (expanded) {
            for (t in m.tasks) {
                val failBadge = t.lastFailureCategory?.let { " · [$it]" } ?: ""
                val deps = if (t.dependsOn.isNotEmpty()) " <- ${t.dependsOn.joinToString(",")}" else ""
                card.addView(makeLabel("• ${t.id} [${t.status}/${t.stage}]$failBadge: ${t.title}$deps", "#E2E8F0", 12f, bold = true))
                val meta = "  role=${t.role} · attempts=${t.attemptCount}${t.assignedSummary?.let { " · $it" } ?: ""}"
                card.addView(makeLabel(meta, "#94A3B8", 11f))
                t.lastError?.let { card.addView(makeLabel("  ⚠ ${it.take(180)}", "#FCA5A5", 11f)) }
                if (t.recentLogs.isNotEmpty()) {
                    card.addView(makeLabel("  Log: ${t.recentLogs.last().take(160)}", "#64748B", 10f))
                }
            }
        }
        return card
    }

    // =========================================================================
    // TAB 2: TRULY ACTIVE AGENTS + PAGINATED HISTORY + LOCKS (Hierarchy #3 & #6)
    // =========================================================================
    private fun renderAgentsTab(status: DaemonStatusModel?) {
        if (status == null) return
        val activeList = status.agents.filter {
            it.isActive && (searchQuery.isEmpty() || "${it.name} ${it.provider} ${it.currentTask} ${it.entityKind}".lowercase().contains(searchQuery))
        }
        addCollapsibleSection("active_agents", "3. TRULY ACTIVE AGENTS (${activeList.size})", defaultCollapsed = false) { box ->
            if (activeList.isEmpty()) {
                box.addView(makeLabel("No active coding agents currently running.", "#94A3B8", 12f))
            } else {
                for (a in activeList) {
                    box.addView(buildAgentCard(a))
                }
            }
        }

        addCollapsibleSection("locks", "ACTIVE FILE LOCKS (${status.locks.size})", defaultCollapsed = status.locks.isEmpty()) { box ->
            if (status.locks.isEmpty()) {
                box.addView(makeLabel("No active locks.", "#94A3B8", 12f))
            } else {
                for (l in status.locks) {
                    val card = makeCard()
                    card.addView(makeLabel("${l.path} (#${l.fencingToken})", "#F1F5F9", 13f, bold = true))
                    card.addView(makeLabel("Owner: ${l.agentName} · ${l.reason}", "#94A3B8", 12f))
                    card.addView(Button(this).apply {
                        text = "Force Release"
                        setOnClickListener { runRemoteAction { api.forceReleaseLock(l.path) } }
                    })
                    box.addView(card)
                }
            }
        }

        val histAll = status.historicalAgents.filter {
            searchQuery.isEmpty() || "${it.name} ${it.provider} ${it.currentTask} ${it.entityKind}".lowercase().contains(searchQuery)
        }
        val pageSize = 15
        val totalPages = max(1, ceil(histAll.size.toDouble() / pageSize).toInt())
        if (historyPage >= totalPages) historyPage = 0
        val pageSlice = histAll.drop(historyPage * pageSize).take(pageSize)
        val zombieTxt = if (status.agentSummary.zombies > 0) " · ${status.agentSummary.zombies} zombie" else ""

        addCollapsibleSection(
            "history_agents",
            "6. HISTORICAL & DISCONNECTED SESSIONS (${status.historicalAgentsTotal}$zombieTxt)",
            defaultCollapsed = true,
        ) { box ->
            if (pageSlice.isEmpty()) {
                box.addView(makeLabel("No historical sessions recorded.", "#94A3B8", 12f))
            } else {
                for (a in pageSlice) {
                    box.addView(buildAgentCard(a))
                }
                if (totalPages > 1) {
                    val pager = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
                    pager.addView(Button(this).apply {
                        text = "← Prev"
                        isEnabled = historyPage > 0
                        setOnClickListener {
                            historyPage = max(0, historyPage - 1)
                            renderCurrentTab()
                        }
                    })
                    pager.addView(makeLabel("  Page ${historyPage + 1}/$totalPages  ", "#94A3B8", 12f))
                    pager.addView(Button(this).apply {
                        text = "Next →"
                        isEnabled = historyPage < totalPages - 1
                        setOnClickListener {
                            historyPage += 1
                            renderCurrentTab()
                        }
                    })
                    box.addView(pager)
                }
            }
        }
    }

    private fun buildAgentCard(a: AgentSessionModel): LinearLayout {
        val card = makeCard()
        card.addView(makeLabel("${a.name} [${a.status} · ${a.entityKind}]", "#F1F5F9", 13f, bold = true))
        card.addView(makeLabel("${a.provider} (${a.source}) · ${a.currentTask}", "#94A3B8", 12f))
        a.stepProgress?.let { card.addView(makeLabel(it, "#64748B", 11f)) }

        // NEVER display inapplicable Pause/Stop buttons — strictly honor `allowedControls`
        val btnRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, 10, 0, 0)
        }
        if (a.allowedControls.contains("approve") && a.pendingApproval != null && a.pendingApproval.decision == null) {
            card.addView(makeLabel("⏸ ${a.pendingApproval.prompt}", "#FFD93D", 12f))
            btnRow.addView(Button(this).apply {
                text = "Approve"
                setOnClickListener { runRemoteAction { api.agentAction(a.id, "approve") } }
            })
            btnRow.addView(Button(this).apply {
                text = "Reject"
                setOnClickListener { runRemoteAction { api.agentAction(a.id, "reject") } }
            })
        } else {
            if (a.allowedControls.contains("pause")) {
                btnRow.addView(Button(this).apply {
                    text = "Pause"
                    setOnClickListener { runRemoteAction { api.agentAction(a.id, "pause") } }
                })
            }
            if (a.allowedControls.contains("stop")) {
                btnRow.addView(Button(this).apply {
                    text = "Stop"
                    setOnClickListener { runRemoteAction { api.agentAction(a.id, "stop") } }
                })
            }
        }
        if (btnRow.childCount > 0) card.addView(btnRow)
        return card
    }

    // =========================================================================
    // TAB 3: QUOTAS & DEDUPLICATED ALERTS (Hierarchy #4)
    // =========================================================================
    private fun renderQuotasTab(status: DaemonStatusModel?) {
        if (status == null) return
        addCollapsibleSection("quotas", "4. QUOTAS & TELEMETRY PROVENANCE", defaultCollapsed = false) { box ->
            status.aggregateBasis?.let {
                box.addView(makeLabel("Aggregate: ${status.aggregatePercent?.let { p -> "${p.roundToInt()}%" } ?: "n/a"} · $it", "#94A3B8", 12f))
            }
            if (status.aggregateSkipped.isNotEmpty()) {
                box.addView(makeLabel("Excluded from average: ${status.aggregateSkipped.joinToString(", ")}", "#64748B", 11f))
            }
            val activeProviders = status.providers.filter { it.active }
            if (activeProviders.isEmpty()) {
                box.addView(makeLabel("No active providers detected.", "#94A3B8", 12f))
            } else {
                for (p in activeProviders) {
                    val card = makeCard()
                    val title = if (p.plan != null) "${p.label} · ${p.plan}" else p.label
                    card.addView(makeLabel(title, "#F1F5F9", 14f, bold = true))
                    val provMeta = listOfNotNull(
                        p.source?.let { "Source: $it" },
                        p.availability?.let { "State: $it" },
                        p.freshnessMs?.let { "Fresh: ${WidgetFormatter.formatFreshness(it)}" },
                    ).joinToString(" · ")
                    if (provMeta.isNotBlank()) {
                        card.addView(makeLabel(provMeta, "#64748B", 11f))
                    }
                    p.availabilityDetail?.let {
                        card.addView(makeLabel("⚠ $it", "#FFD93D", 11f))
                    }
                    for (w in p.windows.filter { !it.secondary }) {
                        if (w.confidence == "unknown") {
                            card.addView(makeLabel("${w.label}: Unknown (${w.detail ?: "unavailable"})", "#94A3B8", 12f))
                        } else {
                            val reset = WidgetFormatter.formatCountdown(w.resetsAtIso)
                            val burn = w.burnRatePerHour?.let { " · ${it.roundToInt()}%/h" } ?: ""
                            val warn = if (w.willExhaustBeforeReset) " ⚠ exhausts early" else ""
                            card.addView(
                                makeLabel(
                                    "${w.label}: ${w.percent.roundToInt()}% [${w.confidence}] (reset $reset)$burn$warn",
                                    "#CBD5E1",
                                    12f,
                                )
                            )
                            card.addView(ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
                                max = 100
                                progress = w.percent.roundToInt().coerceIn(0, 100)
                            })
                        }
                    }
                    box.addView(card)
                }
            }
        }

        val alerts = status.notifications.filter {
            searchQuery.isEmpty() || "${it.title} ${it.message} ${it.kind}".lowercase().contains(searchQuery)
        }
        addCollapsibleSection("alerts", "DEDUPLICATED ALERTS (${alerts.count { !it.acked && it.resolvedAtMs == null }} active / ${alerts.size} total)", defaultCollapsed = false) { box ->
            if (alerts.isEmpty()) {
                box.addView(makeLabel("No alerts.", "#94A3B8", 12f))
            } else {
                for (n in alerts.take(25)) {
                    val card = makeCard()
                    val countTag = if (n.updateCount > 1) " · ↻${n.updateCount}" else ""
                    val resolvedTag = if (n.resolvedAtMs != null) " [RESOLVED]" else ""
                    card.addView(makeLabel("[${n.severity.uppercase()}] ${n.title}$countTag$resolvedTag", "#F1F5F9", 13f, bold = true))
                    card.addView(makeLabel(n.message, "#94A3B8", 12f))
                    if (!n.acked && n.resolvedAtMs == null) {
                        card.addView(Button(this).apply {
                            text = "Acknowledge"
                            setOnClickListener { runRemoteAction { api.ackNotification(n.id) } }
                        })
                    }
                    box.addView(card)
                }
            }
        }
    }

    // =========================================================================
    // TAB 4: MULTI-REPO & MULTI-PROJECT BACKLOG (Hierarchy #5)
    // =========================================================================
    private fun renderBacklogTab(status: DaemonStatusModel?) {
        if (status == null) return
        val filtered = status.kanbanTasks.filter {
            searchQuery.isEmpty() ||
                "${it.id} ${it.title} ${it.repo ?: ""} ${it.project ?: ""} ${it.status}".lowercase().contains(searchQuery)
        }
        addCollapsibleSection("backlog", "5. PROJECTS & BACKLOG (${filtered.size})", defaultCollapsed = false) { box ->
            if (filtered.isEmpty()) {
                box.addView(makeLabel("No Kanban tasks match this filter.", "#94A3B8", 12f))
            } else {
                for (t in filtered.take(40)) {
                    val card = makeCard()
                    card.addView(makeLabel("[${t.status}] ${t.id}: ${t.title}", "#F1F5F9", 13f, bold = true))
                    val refsTxt = if (t.projectRefs.isNotEmpty()) {
                        t.projectRefs.joinToString(" · ") { "${it.projectTitle}${it.statusColumn?.let { c -> " ($c)" } ?: ""}" }
                    } else t.project ?: ""
                    val meta = listOfNotNull(t.source, t.repo, refsTxt.ifBlank { null }).joinToString(" · ")
                    card.addView(makeLabel(meta, "#94A3B8", 11f))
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
                    box.addView(card)
                }
            }
        }
    }

    // =========================================================================
    // TAB 5: CONFIG, SCOPED PAIRING, MANDATES & DIAGNOSTICS
    // =========================================================================
    private fun renderSettingsTab(status: DaemonStatusModel?) {
        addCollapsibleSection("conn_settings", "CONNECTION & SCOPED QR PAIRING", defaultCollapsed = false) { box ->
            val card = makeCard()
            card.addView(makeLabel("Android uses scoped read/supervise (or approve) tokens — no admin token needed to supervise.", "#94A3B8", 11f))

            val urlInput = EditText(this).apply {
                hint = "Daemon URL (e.g. http://10.8.0.1:4848)"
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
                setTextColor(Color.parseColor("#F1F5F9"))
                setHintTextColor(Color.parseColor("#94A3B8"))
                setText(prefs.daemonUrl)
            }
            val tokenInput = EditText(this).apply {
                hint = "Scoped Bearer Token (ask_...)"
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                setTextColor(Color.parseColor("#F1F5F9"))
                setHintTextColor(Color.parseColor("#94A3B8"))
                setText(prefs.daemonToken)
            }
            val pairInput = EditText(this).apply {
                hint = "Paste ask://pair?... URI from CLI or VS Code"
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
                setTextColor(Color.parseColor("#F1F5F9"))
                setHintTextColor(Color.parseColor("#94A3B8"))
            }
            card.addView(urlInput)
            card.addView(tokenInput)
            card.addView(pairInput)

            if (prefs.pairedLabel.isNotBlank() || prefs.pairedScopes.isNotEmpty()) {
                val scopeSummary = if (prefs.pairedScopes.isNotEmpty()) prefs.pairedScopes.joinToString(", ") else "default"
                val labelTxt = prefs.pairedLabel.ifBlank { "Paired client" }
                card.addView(makeLabel("Paired: $labelTxt · scopes=[$scopeSummary]", "#38BDF8", 11f))
            }
            if (!prefs.lastSseError.isNullOrBlank()) {
                card.addView(makeLabel("Last SSE status: ${prefs.lastSseError}", "#F59E0B", 11f))
            }

            val btnRow = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                setPadding(0, 10, 0, 0)
            }
            btnRow.addView(Button(this).apply {
                text = "Save & Sync"
                setOnClickListener {
                    val pairRaw = pairInput.text.toString().trim()
                    if (pairRaw.isNotEmpty()) {
                        when (val parsed = applyPairingUri(pairRaw)) {
                            is PairingParseResult.Success -> {
                                urlInput.setText(parsed.data.url)
                                tokenInput.setText(parsed.data.token)
                                pairInput.setText("")
                            }
                            is PairingParseResult.Error -> {
                                txtConnectionStatus.text = "Invalid pairing URI: ${parsed.reason}"
                                return@setOnClickListener
                            }
                        }
                    } else {
                        prefs.daemonUrl = urlInput.text.toString()
                        prefs.daemonToken = tokenInput.text.toString()
                        prefs.lastSseError = null
                    }
                    // Notify background SSE service if running so it reconnects immediately with the updated URL/token
                    try {
                        val reloadIntent = Intent(this@MainActivity, SupervisionService::class.java)
                            .setAction(SupervisionService.ACTION_RELOAD_CONFIG)
                            .putExtra(SupervisionService.EXTRA_DAEMON_URL, prefs.daemonUrl)
                            .putExtra(SupervisionService.EXTRA_DAEMON_TOKEN, prefs.daemonToken)
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                            startForegroundService(reloadIntent)
                        } else {
                            startService(reloadIntent)
                        }
                    } catch (_: Exception) {
                        /* non-fatal if service not permitted in current state */
                    }
                    syncNow()
                }
            })
            btnRow.addView(Button(this).apply {
                text = "Live SSE Alerts"
                setOnClickListener {
                    val svcIntent = Intent(this@MainActivity, SupervisionService::class.java)
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        startForegroundService(svcIntent)
                    } else {
                        startService(svcIntent)
                    }
                    txtConnectionStatus.text = "Background SSE supervision started"
                }
            })
            card.addView(btnRow)

            if (status != null && status.listeningUrls.isNotEmpty()) {
                card.addView(makeLabel("Daemon listeners: ${status.listeningUrls.joinToString(", ")}", "#64748B", 11f))
            }
            box.addView(card)
        }

        val mandates = status?.mandates ?: emptyList()
        addCollapsibleSection("mandates", "PERSISTENT AUTONOMY MANDATES (${mandates.size})", defaultCollapsed = false) { box ->
            val installBtn = Button(this).apply {
                text = "+ Install Dev Autonomy Preset"
                setOnClickListener { runRemoteAction { api.installDevMandates() } }
            }
            box.addView(installBtn)
            if (mandates.isEmpty()) {
                box.addView(makeLabel("No active mandates.", "#94A3B8", 12f))
            } else {
                for (m in mandates) {
                    val card = makeCard()
                    card.addView(makeLabel("${m.name} [${m.environment}]", "#F1F5F9", 13f, bold = true))
                    card.addView(makeLabel("Actions: ${m.actions.joinToString(", ")} · target=${m.targetBranchPattern} · used ${m.usageCount}×", "#94A3B8", 11f))
                    card.addView(Button(this).apply {
                        text = "Revoke Mandate"
                        setOnClickListener { runRemoteAction { api.revokeMandate(m.id) } }
                    })
                    box.addView(card)
                }
            }
        }
    }
}
