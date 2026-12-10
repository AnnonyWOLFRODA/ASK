package io.github.annonywolfroda.ask.data

import org.json.JSONArray
import org.json.JSONObject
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
    val workspace: String,
    val status: String,
    val currentTask: String,
    val stepProgress: String?,
    val tokensUsed: Long,
    val pendingApproval: PendingApprovalModel?,
)

data class ResourceLockModel(
    val path: String,
    val agentId: String,
    val agentName: String,
    val reason: String,
    val fencingToken: Long,
    val expiresAtMs: Long,
)

data class KanbanTaskModel(
    val id: String,
    val title: String,
    val status: String,
    val source: String,
    val assignedAgentId: String?,
)

data class AppNotificationModel(
    val id: String,
    val kind: String,
    val severity: String,
    val title: String,
    val message: String,
    val createdAtMs: Long,
    val acked: Boolean,
)

data class DaemonStatusModel(
    val version: String,
    val timestamp: String,
    val aggregatePercent: Double?,
    val providers: List<ProviderQuotaModel>,
    val agents: List<AgentSessionModel>,
    val locks: List<ResourceLockModel>,
    val kanbanTasks: List<KanbanTaskModel>,
    val notifications: List<AppNotificationModel>,
)

object StatusParser {
    private fun optNullableString(obj: JSONObject?, key: String): String? {
        if (obj == null || obj.isNull(key)) return null
        val v = obj.optString(key, "")
        return v.ifEmpty { null }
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
        val locks = parseLocks(root.optJSONArray("locks"))
        val kanbanObj = root.optJSONObject("kanban")
        val tasks = parseKanbanTasks(kanbanObj?.optJSONArray("tasks"))
        val notifications = parseNotifications(root.optJSONArray("notifications"))

        return DaemonStatusModel(
            version = root.optString("version", "5.0.0"),
            timestamp = root.optString("timestamp", ""),
            aggregatePercent = aggPct,
            providers = providers,
            agents = agents,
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
            out.add(
                AgentSessionModel(
                    id = a.optString("id"),
                    name = a.optString("name"),
                    provider = a.optString("provider", "unknown"),
                    workspace = a.optString("workspace", ""),
                    status = a.optString("status", "idle"),
                    currentTask = a.optString("currentTask", ""),
                    stepProgress = optNullableString(a, "stepProgress"),
                    tokensUsed = a.optLong("tokensUsed", 0L),
                    pendingApproval = approval,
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
            out.add(
                KanbanTaskModel(
                    id = t.optString("id"),
                    title = t.optString("title"),
                    status = t.optString("status", "todo"),
                    source = t.optString("source", "local"),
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
                else -> p.label.take(4)
            }
            val pct = primary.percent.roundToInt()
            val reset = formatCountdown(primary.resetsAtIso, nowMs)
            "$shortName ${pct}% ($reset)"
        }
    }

    fun formatAgentWidgetBody(status: DaemonStatusModel): String {
        val activeAgents = status.agents.filter { it.status != "completed" && it.status != "stopped" }
        if (activeAgents.isEmpty()) {
            val tasksOpen = status.kanbanTasks.count { it.status != "done" }
            return "No active coding agents · $tasksOpen open Kanban task(s)"
        }
        return activeAgents.take(2).joinToString("\n") { a ->
            val icon = when (a.status) {
                "waiting_approval" -> "⏸"
                "error", "blocked" -> "⚠"
                else -> "▶"
            }
            "$icon ${a.name} [${a.status}]: ${a.currentTask.take(48)}"
        }
    }
}
