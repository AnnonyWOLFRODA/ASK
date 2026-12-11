package io.github.annonywolfroda.ask.data

import android.content.Context
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

class ConfigPrefs(context: Context) {
    private val prefs = context.getSharedPreferences("ask_prefs", Context.MODE_PRIVATE)

    var daemonUrl: String
        get() = prefs.getString("daemon_url", "http://10.0.2.2:4848") ?: "http://10.0.2.2:4848"
        set(value) = prefs.edit().putString("daemon_url", value.trim().trimEnd('/')).apply()

    var daemonToken: String
        get() = prefs.getString("daemon_token", "") ?: ""
        set(value) = prefs.edit().putString("daemon_token", value.trim()).apply()

    var cachedStatusJson: String?
        get() = prefs.getString("cached_status_json", null)
        set(value) = prefs.edit().putString("cached_status_json", value).apply()

    var lastSyncEpochMs: Long
        get() = prefs.getLong("last_sync_epoch_ms", 0L)
        set(value) = prefs.edit().putLong("last_sync_epoch_ms", value).apply()

    var activeTab: String
        get() = prefs.getString("active_tab", "missions") ?: "missions"
        set(value) = prefs.edit().putString("active_tab", value).apply()

    var quietHoursStart: Int
        get() = prefs.getInt("quiet_start", -1)
        set(value) = prefs.edit().putInt("quiet_start", value).apply()

    var quietHoursEnd: Int
        get() = prefs.getInt("quiet_end", -1)
        set(value) = prefs.edit().putInt("quiet_end", value).apply()

    var notifyMinorWarnings: Boolean
        get() = prefs.getBoolean("notify_minor_warnings", true)
        set(value) = prefs.edit().putBoolean("notify_minor_warnings", value).apply()

    fun isSectionCollapsed(key: String, defaultCollapsed: Boolean = false): Boolean {
        return prefs.getBoolean("sec_collapsed_$key", defaultCollapsed)
    }

    fun setSectionCollapsed(key: String, collapsed: Boolean) {
        prefs.edit().putBoolean("sec_collapsed_$key", collapsed).apply()
    }
}

class AskApiClient(private val prefs: ConfigPrefs) {
    private fun openConnection(path: String, method: String): HttpURLConnection {
        val base = prefs.daemonUrl.trimEnd('/')
        val conn = URL("$base$path").openConnection() as HttpURLConnection
        conn.requestMethod = method
        conn.connectTimeout = 5000
        conn.readTimeout = 8000
        conn.setRequestProperty("Accept", "application/json")
        if (prefs.daemonToken.isNotBlank()) {
            conn.setRequestProperty("Authorization", "Bearer ${prefs.daemonToken}")
        }
        return conn
    }

    private fun readResponse(conn: HttpURLConnection): String {
        val stream = if (conn.responseCode in 200..299) conn.inputStream else conn.errorStream
        val body = stream?.bufferedReader()?.use { it.readText() } ?: ""
        if (conn.responseCode !in 200..299) {
            throw RuntimeException("HTTP ${conn.responseCode}: $body")
        }
        return body
    }

    private fun postJson(path: String, payload: JSONObject = JSONObject()): String {
        val conn = openConnection(path, "POST")
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
        OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use {
            it.write(payload.toString())
        }
        return readResponse(conn)
    }

    fun checkHealth(): JSONObject {
        val conn = openConnection("/api/v1/health", "GET")
        return JSONObject(readResponse(conn))
    }

    fun fetchStatus(): DaemonStatusModel {
        val conn = openConnection("/api/v1/status", "GET")
        val json = readResponse(conn)
        prefs.cachedStatusJson = json
        prefs.lastSyncEpochMs = System.currentTimeMillis()
        return StatusParser.parseDaemonStatus(json)
    }

    fun triggerRefresh(): DaemonStatusModel {
        val raw = postJson("/api/v1/refresh")
        val statusObj = JSONObject(raw).optJSONObject("status")
        val json = statusObj?.toString() ?: raw
        prefs.cachedStatusJson = json
        prefs.lastSyncEpochMs = System.currentTimeMillis()
        return StatusParser.parseDaemonStatus(json)
    }

    private fun encodePathSegment(raw: String): String {
        return URLEncoder.encode(raw, "UTF-8").replace("+", "%20")
    }

    fun decideApproval(approvalId: String, decision: String, persistAsMandate: Boolean = false) {
        val payload = JSONObject()
            .put("decision", decision)
            .put("autoResume", decision == "approved")
            .put("persistAsMandate", persistAsMandate)
        postJson("/api/v1/approvals/${encodePathSegment(approvalId)}/decide", payload)
    }

    fun missionAction(missionId: String, action: String) {
        postJson("/api/v1/missions/${encodePathSegment(missionId)}/$action")
    }

    fun closeMission(missionId: String, reason: String) {
        postJson(
            "/api/v1/missions/${encodePathSegment(missionId)}/close",
            JSONObject().put("reason", reason).put("note", "Closed from ASK Android"),
        )
    }

    fun installDevMandates() {
        postJson("/api/v1/mandates/preset/dev", JSONObject())
    }

    fun revokeMandate(mandateId: String) {
        postJson(
            "/api/v1/mandates/${encodePathSegment(mandateId)}/revoke",
            JSONObject().put("reason", "Revoked from ASK Android"),
        )
    }

    fun agentAction(agentId: String, action: String) {
        postJson("/api/v1/agents/${encodePathSegment(agentId)}/action", JSONObject().put("action", action))
    }

    fun forceReleaseLock(path: String) {
        postJson("/api/v1/locks/release", JSONObject().put("path", path).put("force", true))
    }

    fun updateTaskStatus(taskId: String, status: String) {
        postJson("/api/v1/kanban/tasks/${encodePathSegment(taskId)}/status", JSONObject().put("status", status))
    }

    fun ackNotification(id: String) {
        postJson("/api/v1/notifications/${encodePathSegment(id)}/ack")
    }

    fun streamSseEvents(
        onEvent: (event: String, data: String) -> Unit,
        isRunning: () -> Boolean,
    ) {
        val base = prefs.daemonUrl.trimEnd('/')
        val conn = URL("$base/api/v1/events").openConnection() as HttpURLConnection
        conn.requestMethod = "GET"
        conn.connectTimeout = 5000
        conn.readTimeout = 45000
        conn.setRequestProperty("Accept", "text/event-stream")
        if (prefs.daemonToken.isNotBlank()) {
            conn.setRequestProperty("Authorization", "Bearer ${prefs.daemonToken}")
        }
        BufferedReader(InputStreamReader(conn.inputStream)).use { reader ->
            var currentEvent = "message"
            val dataBuf = StringBuilder()
            while (isRunning()) {
                val line = reader.readLine() ?: break
                if (line.startsWith(":")) {
                    continue
                } else if (line.startsWith("event:")) {
                    currentEvent = line.removePrefix("event:").trim()
                } else if (line.startsWith("data:")) {
                    dataBuf.append(line.removePrefix("data:").trim())
                } else if (line.isEmpty() && dataBuf.isNotEmpty()) {
                    onEvent(currentEvent, dataBuf.toString())
                    currentEvent = "message"
                    dataBuf.clear()
                }
            }
        }
    }
}
