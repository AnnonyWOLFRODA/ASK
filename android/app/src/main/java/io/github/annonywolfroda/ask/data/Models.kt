package io.github.annonywolfroda.ask.data

import org.json.JSONArray
import org.json.JSONObject
import java.net.URLDecoder
import java.time.Instant
import kotlin.math.max
import kotlin.math.roundToInt

data class QuotaWindowModel(
    val key: String,
    val label: String,
    val scope: String,
    val percent: Double,
    val resetsAtIso: String?,
    val detail: String?,
    val secondary: Boolean,
    val confidence: String = "verified",
    val burnRatePerHour: Double?,
    val willExhaustBeforeReset: Boolean,
)

data class ProviderQuotaModel(
    val id: String,
    val label: String,
    val detected: Boolean,
    val enabled: Boolean,
    val active: Boolean,
    val plan: String?,
    val source: String?,
    val availability: String?,
    val availabilityDetail: String?,
    val freshnessMs: Long?,
    val quotaStatus: String?,
    val windows: List<QuotaWindowModel>,
    val error: String?,
)

data class PendingApprovalModel(
    val id: String,
    val prompt: String,
    val decision: String?,
)

data class AgentSessionModel(
    val id: String,
    val name: String,
    val provider: String,
    val source: String = "daemon",
    val entityKind: String = "unknown",
    val isActive: Boolean = true,
    val isZombie: Boolean = false,
    val allowedControls: List<String> = listOf("inspect"),
    val workspace: String,
    val status: String,
    val currentTask: String,
    val stepProgress: String?,
    val tokensUsed: Long,
    val updatedAtMs: Long = 0L,
    val pendingApproval: PendingApprovalModel?,
)

data class MissionTaskModel(
    val id: String,
    val title: String,
    val role: String,
    val status: String,
    val stage: String,
    val dependsOn: List<String>,
    val lastFailureCategory: String?,
    val lastError: String?,
    val assignedSummary: String?,
    val attemptCount: Int,
    val recentLogs: List<String>,
)

data class MissionModel(
    val id: String,
    val title: String,
    val objective: String,
    val workspaceRoot: String,
    val status: String,
    val stage: String,
    val updatedAtMs: Long,
    val tasks: List<MissionTaskModel>,
)

data class MissionApprovalModel(
    val id: String,
    val missionId: String,
    val taskId: String?,
    val kind: String,
    val exactAction: String?,
    val initiator: String?,
    val decidingAuthority: String,
    val requestRecipient: String,
    val title: String,
    val prompt: String,
    val reason: String,
    val justification: String?,
    val repo: String?,
    val branch: String?,
    val targetBranch: String?,
    val environment: String?,
    val risksAndConsequences: List<String>,
    val acceptEffect: String?,
    val rejectEffect: String?,
    val failureCategory: String?,
    val canPersistAsMandate: Boolean,
    val status: String,
    val createdAtMs: Long,
    val expiresAtMs: Long?,
)

data class MandateModel(
    val id: String,
    val name: String,
    val status: String,
    val actions: List<String>,
    val repo: String,
    val targetBranchPattern: String,
    val environment: String,
    val usageCount: Int,
)

data class ResourceLockModel(
    val path: String,
    val agentId: String,
    val agentName: String,
    val reason: String,
    val fencingToken: Long,
    val expiresAtMs: Long,
)

data class KanbanProjectRefModel(
    val projectId: String,
    val projectTitle: String,
    val statusColumn: String?,
)

data class KanbanTaskModel(
    val id: String,
    val title: String,
    val status: String,
    val source: String,
    val repo: String?,
    val project: String?,
    val projectRefs: List<KanbanProjectRefModel>,
    val assignedAgentId: String?,
)

data class AppNotificationModel(
    val id: String,
    val kind: String,
    val severity: String,
    val title: String,
    val message: String,
    val createdAtMs: Long,
    val updatedAtMs: Long?,
    val updateCount: Int,
    val resolvedAtMs: Long?,
    val acked: Boolean,
)

data class AgentSummaryModel(
    val active: Int,
    val historical: Int,
    val zombies: Int,
    val total: Int,
)

data class DaemonStatusModel(
    val version: String,
    val timestamp: String,
    val generatedAtMs: Long,
    val dataAgeMs: Long,
    val listeningUrls: List<String>,
    val authScopes: List<String>,
    val aggregatePercent: Double?,
    val aggregateBasis: String?,
    val aggregateSkipped: List<String>,
    val providers: List<ProviderQuotaModel>,
    val agents: List<AgentSessionModel>,
    val historicalAgents: List<AgentSessionModel>,
    val historicalAgentsTotal: Int,
    val agentSummary: AgentSummaryModel,
    val missions: List<MissionModel>,
    val approvals: List<MissionApprovalModel>,
    val mandates: List<MandateModel>,
    val locks: List<ResourceLockModel>,
    val kanbanTasks: List<KanbanTaskModel>,
    val notifications: List<AppNotificationModel>,
)

data class ParsedPairingUri(
    val url: String,
    val token: String,
    val scopes: List<String>,
    val label: String?,
    val fingerprint: String?,
)

sealed class PairingParseResult {
    data class Success(val data: ParsedPairingUri) : PairingParseResult()
    data class Error(val reason: String) : PairingParseResult()
}

object PairingUriParser {
    private val VALID_SCOPES = setOf("read", "supervise", "approve", "admin")

    fun parseDetailed(raw: String): PairingParseResult {
        val cleaned = raw.trim().replace(Regex("[\\r\\n]+"), "")
        if (cleaned.isEmpty()) {
            return PairingParseResult.Error("Pairing URI is empty")
        }
        if (!cleaned.startsWith("ask://pair?")) {
            return PairingParseResult.Error("URI must start with ask://pair?")
        }
        val query = cleaned.substringAfter("ask://pair?", "")
        if (query.isBlank()) {
            return PairingParseResult.Error("Missing query parameters in pairing URI")
        }
        val params = mutableMapOf<String, String>()
        for (pair in query.split("&")) {
            val idx = pair.indexOf('=')
            if (idx <= 0) continue
            try {
                val k = URLDecoder.decode(pair.substring(0, idx), "UTF-8")
                val v = URLDecoder.decode(pair.substring(idx + 1), "UTF-8")
                params[k] = v
            } catch (_: Exception) {
                return PairingParseResult.Error("Malformed URL-encoding in pairing URI")
            }
        }
        val url = params["url"]?.trim()?.trimEnd('/') ?: ""
        if (url.isBlank()) {
            return PairingParseResult.Error("Missing required 'url' parameter")
        }
        val validUrl = try {
            val uri = java.net.URI(url)
            (uri.scheme == "http" || uri.scheme == "https") && !uri.host.isNullOrBlank()
        } catch (_: Exception) {
            false
        }
        if (!validUrl) {
            return PairingParseResult.Error("Invalid daemon URL (expected http:// or https:// with host)")
        }
        val token = params["token"]?.trim() ?: ""
        if (token.isBlank()) {
            return PairingParseResult.Error("Missing required 'token' parameter")
        }
        if (token.any { it.isWhitespace() }) {
            return PairingParseResult.Error("Token contains invalid whitespace characters")
        }
        val rawScopes = (params["scopes"] ?: "read,supervise")
            .split(",")
            .map { it.trim().lowercase() }
            .filter { it.isNotEmpty() }
        val unknownScopes = rawScopes.filter { it !in VALID_SCOPES }
        if (unknownScopes.isNotEmpty()) {
            return PairingParseResult.Error("Unknown scope(s): ${unknownScopes.joinToString(", ")}")
        }
        val scopes = if (rawScopes.isEmpty()) listOf("read", "supervise") else rawScopes.distinct()
        return PairingParseResult.Success(
            ParsedPairingUri(
                url = url,
                token = token,
                scopes = scopes,
                label = params["label"]?.trim()?.ifBlank { null },
                fingerprint = params["fp"]?.trim()?.ifBlank { null },
            ),
        )
    }

    fun parse(raw: String): ParsedPairingUri? {
        return when (val res = parseDetailed(raw)) {
            is PairingParseResult.Success -> res.data
            is PairingParseResult.Error -> null
        }
    }
}

object StatusParser {
    private fun optNullableString(obj: JSONObject?, key: String): String? {
        if (obj == null || obj.isNull(key)) return null
        val v = obj.optString(key, "")
        return v.ifEmpty { null }
    }

    private fun parseStringArray(arr: JSONArray?): List<String> {
        if (arr == null) return emptyList()
        val out = mutableListOf<String>()
        for (i in 0 until arr.length()) {
            val s = arr.optString(i, "")
            if (s.isNotEmpty()) out.add(s)
        }
        return out
    }

    fun parseDaemonStatus(jsonText: String): DaemonStatusModel {
        val root = JSONObject(jsonText)
        val aggObj = root.optJSONObject("aggregate")
        val aggPct = if (aggObj != null && !aggObj.isNull("percent")) {
            aggObj.optDouble("percent")
        } else {
            null
        }

        val providers = parseProviders(root.optJSONArray("providers"))
        val agents = parseAgents(root.optJSONArray("agents"))
        val historicalAgents = parseAgents(root.optJSONArray("historicalAgents"))
        val summaryObj = root.optJSONObject("agentSummary")
        val summary = if (summaryObj != null) {
            AgentSummaryModel(
                active = summaryObj.optInt("active", agents.count { it.isActive }),
                historical = summaryObj.optInt("historical", historicalAgents.size),
                zombies = summaryObj.optInt("zombies", 0),
                total = summaryObj.optInt("total", agents.size + historicalAgents.size),
            )
        } else {
            AgentSummaryModel(
                active = agents.count { it.isActive },
                historical = historicalAgents.size + agents.count { !it.isActive },
                zombies = agents.count { it.isZombie },
                total = agents.size + historicalAgents.size,
            )
        }

        val missions = parseMissions(root.optJSONArray("missions"))
        val approvals = parseMissionApprovals(root.optJSONArray("approvals"))
        val mandates = parseMandates(root.optJSONArray("mandates"))
        val locks = parseLocks(root.optJSONArray("locks"))
        val kanbanObj = root.optJSONObject("kanban")
        val tasks = parseKanbanTasks(kanbanObj?.optJSONArray("tasks"))
        val notifications = parseNotifications(root.optJSONArray("notifications"))

        return DaemonStatusModel(
            version = root.optString("version", "5.1.1"),
            timestamp = root.optString("timestamp", ""),
            generatedAtMs = root.optLong("generatedAt", System.currentTimeMillis()),
            dataAgeMs = root.optLong("dataAgeMs", 0L),
            listeningUrls = parseStringArray(root.optJSONArray("listeningUrls")),
            authScopes = parseStringArray(root.optJSONArray("authScopes")),
            aggregatePercent = aggPct,
            aggregateBasis = optNullableString(aggObj, "basis"),
            aggregateSkipped = parseStringArray(aggObj?.optJSONArray("incompatibleSkipped")),
            providers = providers,
            agents = agents,
            historicalAgents = historicalAgents,
            historicalAgentsTotal = root.optInt("historicalAgentsTotal", historicalAgents.size),
            agentSummary = summary,
            missions = missions,
            approvals = approvals,
            mandates = mandates,
            locks = locks,
            kanbanTasks = tasks,
            notifications = notifications,
        )
    }

    private fun parseProviders(arr: JSONArray?): List<ProviderQuotaModel> {
        if (arr == null) return emptyList()
        val out = mutableListOf<ProviderQuotaModel>()
        for (i in 0 until arr.length()) {
            val p = arr.getJSONObject(i)
            val snap = p.optJSONObject("snapshot")
            val windows = mutableListOf<QuotaWindowModel>()
            val winArr = snap?.optJSONArray("windows")
            if (winArr != null) {
                for (j in 0 until winArr.length()) {
                    val w = winArr.getJSONObject(j)
                    windows.add(
                        QuotaWindowModel(
                            key = w.optString("key"),
                            label = w.optString("label"),
                            scope = w.optString("scope", "short"),
                            percent = w.optDouble("percent", 0.0),
                            resetsAtIso = optNullableString(w, "resetsAt"),
                            detail = optNullableString(w, "detail"),
                            secondary = w.optBoolean("secondary", false),
                            confidence = w.optString("confidence", "verified"),
                            burnRatePerHour = if (w.isNull("burnRatePerHour")) null else w.optDouble("burnRatePerHour"),
                            willExhaustBeforeReset = w.optBoolean("willExhaustBeforeReset", false),
                        )
                    )
                }
            }
            out.add(
                ProviderQuotaModel(
                    id = p.optString("id"),
                    label = p.optString("label"),
                    detected = p.optBoolean("detected", false),
                    enabled = p.optBoolean("enabled", false),
                    active = p.optBoolean("active", false),
                    plan = optNullableString(snap, "plan"),
                    source = optNullableString(snap, "source"),
                    availability = optNullableString(snap, "availability"),
                    availabilityDetail = optNullableString(snap, "availabilityDetail"),
                    freshnessMs = if (snap == null || snap.isNull("freshnessMs")) null else snap.optLong("freshnessMs"),
                    quotaStatus = optNullableString(snap, "quotaStatus"),
                    windows = windows,
                    error = optNullableString(p, "error"),
                )
            )
        }
        return out
    }

    private fun parseAgents(arr: JSONArray?): List<AgentSessionModel> {
        if (arr == null) return emptyList()
        val out = mutableListOf<AgentSessionModel>()
        for (i in 0 until arr.length()) {
            val a = arr.getJSONObject(i)
            val appObj = a.optJSONObject("pendingApproval")
            val approval = if (appObj != null) {
                PendingApprovalModel(
                    id = appObj.optString("id"),
                    prompt = appObj.optString("prompt"),
                    decision = optNullableString(appObj, "decision"),
                )
            } else {
                null
            }
            val status = a.optString("status", "idle")
            val isZombie = a.optBoolean("isZombie", false)
            val defaultActive = !isZombie && status != "completed" && status != "stopped" && status != "disconnected"
            val isActive = if (a.has("isActive")) a.optBoolean("isActive", defaultActive) else defaultActive
            val controls = if (a.has("allowedControls")) {
                parseStringArray(a.optJSONArray("allowedControls"))
            } else if (isActive) {
                listOf("inspect")
            } else {
                listOf("inspect")
            }
            out.add(
                AgentSessionModel(
                    id = a.optString("id"),
                    name = a.optString("name"),
                    provider = a.optString("provider", "unknown"),
                    source = a.optString("source", "daemon"),
                    entityKind = a.optString("entityKind", if (isZombie) "zombie_process" else if (isActive) "live_process" else "completed_session"),
                    isActive = isActive,
                    isZombie = isZombie,
                    allowedControls = controls,
                    workspace = a.optString("workspace", ""),
                    status = status,
                    currentTask = a.optString("currentTask", ""),
                    stepProgress = optNullableString(a, "stepProgress"),
                    tokensUsed = a.optLong("tokensUsed", 0L),
                    updatedAtMs = a.optLong("updatedAt", 0L),
                    pendingApproval = approval,
                )
            )
        }
        return out
    }

    private fun parseMissions(arr: JSONArray?): List<MissionModel> {
        if (arr == null) return emptyList()
        val out = mutableListOf<MissionModel>()
        for (i in 0 until arr.length()) {
            val m = arr.getJSONObject(i)
            val tArr = m.optJSONArray("tasks")
            val tasks = mutableListOf<MissionTaskModel>()
            if (tArr != null) {
                for (j in 0 until tArr.length()) {
                    val t = tArr.getJSONObject(j)
                    val asg = t.optJSONObject("assigned") ?: t.optJSONObject("assignmentOverride")
                    val asgSummary = if (asg != null) {
                        listOfNotNull(
                            optNullableString(asg, "provider"),
                            optNullableString(asg, "engine"),
                            optNullableString(asg, "model"),
                        ).joinToString(" / ").ifBlank { null }
                    } else null
                    val logs = parseStringArray(t.optJSONArray("logs"))
                    tasks.add(
                        MissionTaskModel(
                            id = t.optString("id"),
                            title = t.optString("title"),
                            role = t.optString("role", "implementer"),
                            status = t.optString("status", "pending"),
                            stage = t.optString("stage", "planned"),
                            dependsOn = parseStringArray(t.optJSONArray("dependsOn")),
                            lastFailureCategory = optNullableString(t, "lastFailureCategory"),
                            lastError = optNullableString(t, "lastError"),
                            assignedSummary = asgSummary,
                            attemptCount = t.optJSONArray("attempts")?.length() ?: 0,
                            recentLogs = logs.takeLast(8),
                        )
                    )
                }
            }
            out.add(
                MissionModel(
                    id = m.optString("id"),
                    title = m.optString("title"),
                    objective = m.optString("objective"),
                    workspaceRoot = m.optString("workspaceRoot", ""),
                    status = m.optString("status", "draft"),
                    stage = m.optString("stage", "planned"),
                    updatedAtMs = m.optLong("updatedAt", 0L),
                    tasks = tasks,
                )
            )
        }
        return out
    }

    private fun parseMissionApprovals(arr: JSONArray?): List<MissionApprovalModel> {
        if (arr == null) return emptyList()
        val out = mutableListOf<MissionApprovalModel>()
        for (i in 0 until arr.length()) {
            val a = arr.getJSONObject(i)
            out.add(
                MissionApprovalModel(
                    id = a.optString("id"),
                    missionId = a.optString("missionId"),
                    taskId = optNullableString(a, "taskId"),
                    kind = a.optString("kind", "arbitration"),
                    exactAction = optNullableString(a, "exactAction"),
                    initiator = optNullableString(a, "initiator"),
                    decidingAuthority = a.optString("decidingAuthority", "human"),
                    requestRecipient = a.optString("requestRecipient", "human"),
                    title = a.optString("title", "Approval Required"),
                    prompt = a.optString("prompt", ""),
                    reason = a.optString("reason", ""),
                    justification = optNullableString(a, "justification"),
                    repo = optNullableString(a, "repo"),
                    branch = optNullableString(a, "branch"),
                    targetBranch = optNullableString(a, "targetBranch"),
                    environment = optNullableString(a, "environment"),
                    risksAndConsequences = parseStringArray(a.optJSONArray("risksAndConsequences")),
                    acceptEffect = optNullableString(a, "acceptEffect"),
                    rejectEffect = optNullableString(a, "rejectEffect"),
                    failureCategory = optNullableString(a, "failureCategory"),
                    canPersistAsMandate = a.optBoolean("canPersistAsMandate", false),
                    status = a.optString("status", "pending"),
                    createdAtMs = a.optLong("createdAt", 0L),
                    expiresAtMs = if (a.isNull("expiresAt")) null else a.optLong("expiresAt"),
                )
            )
        }
        return out
    }

    private fun parseMandates(arr: JSONArray?): List<MandateModel> {
        if (arr == null) return emptyList()
        val out = mutableListOf<MandateModel>()
        for (i in 0 until arr.length()) {
            val m = arr.getJSONObject(i)
            out.add(
                MandateModel(
                    id = m.optString("id"),
                    name = m.optString("name"),
                    status = m.optString("status", "active"),
                    actions = parseStringArray(m.optJSONArray("actions")),
                    repo = m.optString("repo", "*"),
                    targetBranchPattern = m.optString("targetBranchPattern", "*"),
                    environment = m.optString("environment", "*"),
                    usageCount = m.optInt("usageCount", 0),
                )
            )
        }
        return out
    }

    private fun parseLocks(arr: JSONArray?): List<ResourceLockModel> {
        if (arr == null) return emptyList()
        val out = mutableListOf<ResourceLockModel>()
        for (i in 0 until arr.length()) {
            val l = arr.getJSONObject(i)
            out.add(
                ResourceLockModel(
                    path = l.optString("path"),
                    agentId = l.optString("agentId"),
                    agentName = l.optString("agentName"),
                    reason = l.optString("reason", ""),
                    fencingToken = l.optLong("fencingToken", 0L),
                    expiresAtMs = l.optLong("expiresAt", 0L),
                )
            )
        }
        return out
    }

    private fun parseKanbanTasks(arr: JSONArray?): List<KanbanTaskModel> {
        if (arr == null) return emptyList()
        val out = mutableListOf<KanbanTaskModel>()
        for (i in 0 until arr.length()) {
            val t = arr.getJSONObject(i)
            val refsArr = t.optJSONArray("projectRefs")
            val refs = mutableListOf<KanbanProjectRefModel>()
            if (refsArr != null) {
                for (j in 0 until refsArr.length()) {
                    val r = refsArr.getJSONObject(j)
                    refs.add(
                        KanbanProjectRefModel(
                            projectId = r.optString("projectId"),
                            projectTitle = r.optString("projectTitle"),
                            statusColumn = optNullableString(r, "statusColumn"),
                        )
                    )
                }
            }
            out.add(
                KanbanTaskModel(
                    id = t.optString("id"),
                    title = t.optString("title"),
                    status = t.optString("status", "todo"),
                    source = t.optString("source", "local"),
                    repo = optNullableString(t, "repo"),
                    project = optNullableString(t, "project"),
                    projectRefs = refs,
                    assignedAgentId = optNullableString(t, "assignedAgentId"),
                )
            )
        }
        return out
    }

    private fun parseNotifications(arr: JSONArray?): List<AppNotificationModel> {
        if (arr == null) return emptyList()
        val out = mutableListOf<AppNotificationModel>()
        for (i in 0 until arr.length()) {
            val n = arr.getJSONObject(i)
            out.add(
                AppNotificationModel(
                    id = n.optString("id"),
                    kind = n.optString("kind"),
                    severity = n.optString("severity", "info"),
                    title = n.optString("title"),
                    message = n.optString("message"),
                    createdAtMs = n.optLong("createdAt", 0L),
                    updatedAtMs = if (n.isNull("updatedAt")) null else n.optLong("updatedAt"),
                    updateCount = n.optInt("updateCount", 1),
                    resolvedAtMs = if (n.isNull("resolvedAt")) null else n.optLong("resolvedAt"),
                    acked = n.optBoolean("acked", false),
                )
            )
        }
        return out
    }
}

object WidgetFormatter {
    fun formatCountdown(resetsAtIso: String?, nowMs: Long = System.currentTimeMillis()): String {
        if (resetsAtIso.isNullOrBlank()) return "n/a"
        return try {
            val targetMs = Instant.parse(resetsAtIso).toEpochMilli()
            val diffMin = max(0L, (targetMs - nowMs) / 60000L)
            val h = diffMin / 60
            val m = diffMin % 60
            if (h > 0) "${h}h ${m}m" else "${m}m"
        } catch (_: Exception) {
            "n/a"
        }
    }

    fun formatFreshness(ageMs: Long): String {
        val sec = max(0L, ageMs / 1000L)
        return when {
            sec < 5 -> "just now"
            sec < 60 -> "${sec}s ago"
            sec < 3600 -> "${sec / 60}m ago"
            else -> "${sec / 3600}h ago"
        }
    }

    fun formatQuotaWidgetSummary(status: DaemonStatusModel, nowMs: Long = System.currentTimeMillis()): String {
        val activeProviders = status.providers.filter { it.active && it.windows.isNotEmpty() }
        if (activeProviders.isEmpty()) {
            return "No active providers connected"
        }
        return activeProviders.take(3).joinToString("  |  ") { p ->
            val primary = p.windows.firstOrNull { !it.secondary } ?: p.windows.first()
            val shortName = when (p.id) {
                "claude" -> "CL"
                "codex" -> "CX"
                "copilot" -> "CP"
                "routatic" -> "OC"
                "antigravity" -> "AGY"
                else -> p.label.take(4)
            }
            if (primary.confidence == "unknown") {
                "$shortName Unknown"
            } else {
                val pct = primary.percent.roundToInt()
                val reset = formatCountdown(primary.resetsAtIso, nowMs)
                "$shortName ${pct}% ($reset)"
            }
        }
    }

    fun formatAgentWidgetBody(status: DaemonStatusModel): String {
        val pendingDecisions = status.approvals.count { it.status == "pending" && it.requestRecipient == "human" }
        if (pendingDecisions > 0) {
            return "⚠ $pendingDecisions human decision(s) waiting · ${status.agentSummary.active} active agent(s)"
        }
        val activeAgents = status.agents.filter { it.isActive }
        if (activeAgents.isEmpty()) {
            val tasksOpen = status.kanbanTasks.count { it.status != "done" }
            return "No active coding agents · $tasksOpen open backlog task(s)"
        }
        return activeAgents.take(2).joinToString("\n") { a ->
            val icon = when (a.status) {
                "waiting_approval" -> "⏸"
                "error", "blocked" -> "⚠"
                else -> "▶"
            }
            "$icon ${a.name} (${a.status}): ${a.currentTask.take(42)}"
        }
    }
}
