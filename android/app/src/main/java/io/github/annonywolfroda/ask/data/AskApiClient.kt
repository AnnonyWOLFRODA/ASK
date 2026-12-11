package io.github.annonywolfroda.ask.data

import android.content.Context
import org.json.JSONObject
import java.io.BufferedReader
import java.io.EOFException
import java.io.IOException
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.MalformedURLException
import java.net.NoRouteToHostException
import java.net.ProtocolException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.URL
import java.net.URLEncoder
import java.net.UnknownHostException

enum class AskApiErrorCategory {
    UNREACHABLE,
    TIMEOUT,
    HTTP_401_UNAUTHORIZED,
    TOKEN_EXPIRED_OR_REVOKED,
    HTTP_403_HOST_OR_ORIGIN,
    HTTP_403_INSUFFICIENT_SCOPE,
    SSE_ERROR,
    INVALID_PAIRING_URI,
    STREAM_INTERRUPTED,
    HTTP_ERROR,
    UNKNOWN,
}

class AskApiException(
    val category: AskApiErrorCategory,
    val userMessage: String,
    val httpStatus: Int? = null,
    cause: Throwable? = null,
) : RuntimeException(userMessage, cause)

object AskErrorClassifier {
    private val ASK_TOKEN_REGEX = Regex("\\bask_[A-Za-z0-9_-]{8,}")
    private val BEARER_REGEX = Regex("\\bBearer\\s+[A-Za-z0-9._~+/-]+=*", RegexOption.IGNORE_CASE)
    private val HEX_SECRET_REGEX = Regex("\\b[0-9a-fA-F]{40,}\\b")

    /** Ensures no Bearer token or ask_* credential can ever appear in error banners or logs. */
    fun redactSensitiveText(input: String?): String {
        if (input.isNullOrBlank()) return ""
        return input
            .replace(ASK_TOKEN_REGEX, "[REDACTED]")
            .replace(BEARER_REGEX, "Bearer [REDACTED]")
            .replace(HEX_SECRET_REGEX, "[REDACTED]")
    }

    private fun extractServerErrorMessage(rawBody: String): String {
        val trimmed = rawBody.trim()
        if (trimmed.isEmpty()) return ""
        return try {
            val obj = JSONObject(trimmed)
            redactSensitiveText(obj.optString("error", trimmed)).take(180)
        } catch (_: Exception) {
            redactSensitiveText(trimmed).take(180)
        }
    }

    fun classifyHttpError(statusCode: Int, rawBody: String, isSse: Boolean = false): AskApiException {
        val detail = extractServerErrorMessage(rawBody)
        val lower = detail.lowercase()
        val channel = if (isSse) "SSE " else ""

        if (statusCode == 401) {
            if (lower.contains("revoked") || lower.contains("expired")) {
                return AskApiException(
                    category = AskApiErrorCategory.TOKEN_EXPIRED_OR_REVOKED,
                    userMessage = "${channel}Token expired or revoked (HTTP 401) — generate a new pairing URI with 'ask pair qr'",
                    httpStatus = 401,
                )
            }
            return AskApiException(
                category = AskApiErrorCategory.HTTP_401_UNAUTHORIZED,
                userMessage = "${channel}Unauthorized (HTTP 401): ${detail.ifBlank { "missing or invalid token" }}",
                httpStatus = 401,
            )
        }

        if (statusCode == 403) {
            if (lower.contains("origin") || lower.contains("host")) {
                return AskApiException(
                    category = AskApiErrorCategory.HTTP_403_HOST_OR_ORIGIN,
                    userMessage = "${channel}Host/Origin rejected (HTTP 403): daemon rejected this interface Host header — verify --bind-hosts matches the pairing URL",
                    httpStatus = 403,
                )
            }
            return AskApiException(
                category = AskApiErrorCategory.HTTP_403_INSUFFICIENT_SCOPE,
                userMessage = "${channel}Forbidden / insufficient token scope (HTTP 403): ${detail.ifBlank { "action requires higher token scope" }}",
                httpStatus = 403,
            )
        }

        return AskApiException(
            category = if (isSse) AskApiErrorCategory.SSE_ERROR else AskApiErrorCategory.HTTP_ERROR,
            userMessage = "${channel}HTTP $statusCode${if (detail.isNotBlank()) ": $detail" else ""}",
            httpStatus = statusCode,
        )
    }

    fun classifyException(err: Throwable, isSse: Boolean = false): AskApiException {
        if (err is AskApiException) return err
        val safeMsg = redactSensitiveText(err.message)
        val lower = safeMsg.lowercase()

        if (err is SocketTimeoutException) {
            return AskApiException(
                category = AskApiErrorCategory.TIMEOUT,
                userMessage = if (isSse) "SSE stream timed out — reconnecting" else "Connection timed out — check VPN/network reachability",
                cause = err,
            )
        }
        if (err is ConnectException || err is NoRouteToHostException || err is UnknownHostException) {
            return AskApiException(
                category = AskApiErrorCategory.UNREACHABLE,
                userMessage = "Server unreachable (${err.javaClass.simpleName}): verify WireGuard/VPN and daemon status",
                cause = err,
            )
        }
        if (err is MalformedURLException) {
            return AskApiException(
                category = AskApiErrorCategory.INVALID_PAIRING_URI,
                userMessage = "Invalid daemon URL configuration",
                cause = err,
            )
        }
        if (
            err is EOFException ||
            err is ProtocolException ||
            lower.contains("unexpected end of stream") ||
            (err is SocketException && (lower.contains("reset") || lower.contains("closed")))
        ) {
            return AskApiException(
                category = if (isSse) AskApiErrorCategory.SSE_ERROR else AskApiErrorCategory.STREAM_INTERRUPTED,
                userMessage = if (isSse) {
                    "SSE connection dropped — reconnecting"
                } else {
                    "Connection closed unexpectedly (EOF) — verify daemon bindHosts and retry"
                },
                cause = err,
            )
        }
        if (isSse) {
            return AskApiException(
                category = AskApiErrorCategory.SSE_ERROR,
                userMessage = "SSE stream error: ${safeMsg.ifBlank { err.javaClass.simpleName }}",
                cause = err,
            )
        }
        return AskApiException(
            category = AskApiErrorCategory.UNKNOWN,
            userMessage = "Network error: ${safeMsg.ifBlank { err.javaClass.simpleName }}",
            cause = err,
        )
    }

    fun formatForUser(err: Throwable): String {
        val classified = classifyException(err)
        return redactSensitiveText(classified.userMessage)
    }
}

interface AskConnectionConfig {
    var daemonUrl: String
    var daemonToken: String
    var cachedStatusJson: String?
    var lastSyncEpochMs: Long
}

class ConfigPrefs(context: Context) : AskConnectionConfig {
    private val prefs = context.getSharedPreferences("ask_prefs", Context.MODE_PRIVATE)

    override var daemonUrl: String
        get() = prefs.getString("daemon_url", "http://10.0.2.2:4848") ?: "http://10.0.2.2:4848"
        set(value) = prefs.edit().putString("daemon_url", value.trim().trimEnd('/')).apply()

    override var daemonToken: String
        get() = prefs.getString("daemon_token", "") ?: ""
        set(value) = prefs.edit().putString("daemon_token", value.trim()).apply()

    var pairedScopes: List<String>
        get() = (prefs.getString("paired_scopes", "") ?: "")
            .split(",")
            .map { it.trim() }
            .filter { it.isNotEmpty() }
        set(value) = prefs.edit().putString("paired_scopes", value.joinToString(",")).apply()

    var pairedLabel: String
        get() = prefs.getString("paired_label", "") ?: ""
        set(value) = prefs.edit().putString("paired_label", value.trim()).apply()

    var lastSseError: String?
        get() = prefs.getString("last_sse_error", null)
        set(value) = prefs.edit().putString("last_sse_error", value).apply()

    override var cachedStatusJson: String?
        get() = prefs.getString("cached_status_json", null)
        set(value) = prefs.edit().putString("cached_status_json", value).apply()

    override var lastSyncEpochMs: Long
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

class AskApiClient(private val prefs: AskConnectionConfig) {
    private fun openConnection(path: String, method: String, isSse: Boolean = false): HttpURLConnection {
        val base = prefs.daemonUrl.trim().trimEnd('/')
        val conn = URL("$base$path").openConnection() as HttpURLConnection
        conn.requestMethod = method
        conn.connectTimeout = 6000
        conn.readTimeout = if (isSse) 45000 else 10000
        conn.useCaches = false
        conn.instanceFollowRedirects = false
        if (isSse) {
            conn.setRequestProperty("Accept", "text/event-stream")
            conn.setRequestProperty("Cache-Control", "no-cache")
        } else {
            conn.setRequestProperty("Accept", "application/json")
            // Prevent OkHttp stale keep-alive socket reuse causing 'unexpected end of stream' over VPN/WireGuard
            conn.setRequestProperty("Connection", "close")
        }
        val token = prefs.daemonToken.trim()
        if (token.isNotBlank()) {
            conn.setRequestProperty("Authorization", "Bearer $token")
        }
        return conn
    }

    private fun readResponse(conn: HttpURLConnection, isSse: Boolean = false): String {
        val code = conn.responseCode
        val stream = if (code in 200..299) conn.inputStream else conn.errorStream
        val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
        if (code !in 200..299) {
            throw AskErrorClassifier.classifyHttpError(code, body, isSse = isSse)
        }
        return body
    }

    private fun getWithRetry(path: String): String {
        var attempt = 0
        while (true) {
            attempt++
            var conn: HttpURLConnection? = null
            try {
                conn = openConnection(path, "GET", isSse = false)
                return readResponse(conn, isSse = false)
            } catch (err: Exception) {
                val classified = AskErrorClassifier.classifyException(err, isSse = false)
                if (attempt == 1 && classified.category == AskApiErrorCategory.STREAM_INTERRUPTED) {
                    continue
                }
                throw classified
            } finally {
                try {
                    conn?.disconnect()
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun postJson(path: String, payload: JSONObject = JSONObject()): String {
        var conn: HttpURLConnection? = null
        try {
            conn = openConnection(path, "POST", isSse = false)
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use {
                it.write(payload.toString())
            }
            return readResponse(conn, isSse = false)
        } catch (err: Exception) {
            throw AskErrorClassifier.classifyException(err, isSse = false)
        } finally {
            try {
                conn?.disconnect()
            } catch (_: Exception) {
            }
        }
    }

    fun checkHealth(): JSONObject {
        return JSONObject(getWithRetry("/api/v1/health"))
    }

    fun fetchStatus(): DaemonStatusModel {
        val json = getWithRetry("/api/v1/status")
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
        var conn: HttpURLConnection? = null
        try {
            conn = openConnection("/api/v1/events", "GET", isSse = true)
            val code = conn.responseCode
            if (code !in 200..299) {
                val errBody = conn.errorStream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
                throw AskErrorClassifier.classifyHttpError(code, errBody, isSse = true)
            }
            BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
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
        } catch (err: IOException) {
            throw AskErrorClassifier.classifyException(err, isSse = true)
        } catch (err: Exception) {
            throw AskErrorClassifier.classifyException(err, isSse = true)
        } finally {
            try {
                conn?.disconnect()
            } catch (_: Exception) {
            }
        }
    }
}
