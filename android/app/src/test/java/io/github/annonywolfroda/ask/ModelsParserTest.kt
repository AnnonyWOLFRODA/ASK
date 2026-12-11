package io.github.annonywolfroda.ask

import io.github.annonywolfroda.ask.data.AskApiClient
import io.github.annonywolfroda.ask.data.AskApiErrorCategory
import io.github.annonywolfroda.ask.data.AskApiException
import io.github.annonywolfroda.ask.data.AskConnectionConfig
import io.github.annonywolfroda.ask.data.AskErrorClassifier
import io.github.annonywolfroda.ask.data.PairingParseResult
import io.github.annonywolfroda.ask.data.PairingUriParser
import io.github.annonywolfroda.ask.data.StatusParser
import io.github.annonywolfroda.ask.data.WidgetFormatter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.BufferedReader
import java.io.EOFException
import java.io.InputStreamReader
import java.net.ConnectException
import java.net.InetAddress
import java.net.ProtocolException
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.net.URLEncoder
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class ModelsParserTest {
    @Test
    fun parsesDaemonStatusMissionsMandatesAndFormatsWidgets() {
        val sampleJson = """
            {
              "version": "5.1.0",
              "timestamp": "2026-11-15T12:00:00.000Z",
              "generatedAt": 1794744000000,
              "dataAgeMs": 1200,
              "listeningUrls": ["http://127.0.0.1:4848", "http://10.8.0.1:4848"],
              "authScopes": ["read", "supervise"],
              "aggregate": {
                "mode": "average",
                "percent": 65.0,
                "basis": "Average across 1 short-window provider(s)",
                "incompatibleSkipped": ["Antigravity (unknown quota)"]
              },
              "providers": [
                {
                  "id": "claude",
                  "label": "Claude",
                  "detected": true,
                  "enabled": true,
                  "active": true,
                  "error": null,
                  "snapshot": {
                    "plan": "Max",
                    "source": "Claude OAuth API",
                    "availability": "available",
                    "freshnessMs": 1500,
                    "windows": [
                      {
                        "key": "5h",
                        "label": "5-Hour",
                        "scope": "short",
                        "percent": 72.4,
                        "confidence": "verified",
                        "resetsAt": "2026-11-15T14:30:00.000Z",
                        "secondary": false,
                        "burnRatePerHour": 18.5,
                        "willExhaustBeforeReset": true
                      }
                    ]
                  }
                },
                {
                  "id": "antigravity",
                  "label": "Antigravity",
                  "detected": true,
                  "enabled": true,
                  "active": true,
                  "error": null,
                  "snapshot": {
                    "plan": "agy 1.4.0",
                    "source": "agy --version",
                    "availability": "incompatible_version",
                    "availabilityDetail": "Upgrade agy >= 1.5.22",
                    "windows": [
                      {
                        "key": "antigravity-unknown",
                        "label": "Quota unavailable",
                        "scope": "short",
                        "percent": 0,
                        "confidence": "unknown",
                        "detail": "Unknown",
                        "secondary": false
                      }
                    ]
                  }
                }
              ],
              "agents": [
                {
                  "id": "agent-1",
                  "name": "Codex CLI",
                  "provider": "codex",
                  "source": "mcp",
                  "entityKind": "active_task",
                  "isActive": true,
                  "isZombie": false,
                  "allowedControls": ["inspect", "approve", "reject", "pause", "stop"],
                  "workspace": "/repo",
                  "status": "waiting_approval",
                  "currentTask": "Add unit tests",
                  "tokensUsed": 12000,
                  "pendingApproval": {
                    "id": "req-1",
                    "prompt": "Run npm test?",
                    "decision": null
                  }
                }
              ],
              "historicalAgents": [
                {
                  "id": "proc-claude-999",
                  "name": "Claude Code #999 (zombie)",
                  "provider": "claude",
                  "source": "process",
                  "entityKind": "zombie_process",
                  "isActive": false,
                  "isZombie": true,
                  "allowedControls": ["inspect"],
                  "workspace": "/repo",
                  "status": "disconnected",
                  "currentTask": "claude"
                }
              ],
              "historicalAgentsTotal": 240,
              "agentSummary": { "active": 1, "historical": 240, "zombies": 1, "total": 241 },
              "missions": [
                {
                  "id": "mission-abc12345",
                  "title": "API Refactor",
                  "objective": "Refactor auth API and verify tests",
                  "workspaceRoot": "/repo",
                  "status": "waiting_approval",
                  "stage": "implemented",
                  "updatedAt": 1794744000000,
                  "tasks": [
                    {
                      "id": "t1",
                      "title": "Run tests",
                      "role": "tester",
                      "status": "waiting_approval",
                      "stage": "implemented",
                      "dependsOn": [],
                      "lastFailureCategory": "test_failed",
                      "lastError": "2 tests failed",
                      "attempts": [{}],
                      "logs": ["npm test failed"]
                    }
                  ]
                }
              ],
              "approvals": [
                {
                  "id": "arb-1",
                  "missionId": "mission-abc12345",
                  "taskId": "t1",
                  "kind": "git_push",
                  "exactAction": "git_push_work_branch",
                  "initiator": "ask:mission-abc12345:t1",
                  "decidingAuthority": "human",
                  "requestRecipient": "human",
                  "title": "Push working branch",
                  "prompt": "Push ask/t1 to origin?",
                  "reason": "Working branch push",
                  "justification": "Share branch for CI",
                  "repo": "/repo",
                  "branch": "ask/t1",
                  "targetBranch": "dev",
                  "environment": "dev",
                  "risksAndConsequences": ["Pushes commits to remote working branch"],
                  "acceptEffect": "Pushes branch and resumes mission",
                  "rejectEffect": "Cancels task",
                  "canPersistAsMandate": true,
                  "status": "pending",
                  "createdAt": 1794744000000
                }
              ],
              "mandates": [
                {
                  "id": "mnd-1",
                  "name": "Dev branch autonomy",
                  "status": "active",
                  "actions": ["git_push_work_branch", "open_pr"],
                  "repo": "/repo",
                  "targetBranchPattern": "dev",
                  "environment": "dev",
                  "usageCount": 4
                }
              ],
              "locks": [
                {
                  "path": "/repo/src/auth.ts",
                  "agentId": "agent-1",
                  "agentName": "Codex CLI",
                  "reason": "Refactor auth",
                  "fencingToken": 42,
                  "expiresAt": 1794745200000
                }
              ],
              "kanban": {
                "tasks": [
                  {
                    "id": "org/app#18",
                    "title": "Multi-project ticket",
                    "status": "in_progress",
                    "source": "github",
                    "repo": "org/app",
                    "project": "Roadmap",
                    "projectRefs": [
                      { "projectId": "org/projects/1", "projectTitle": "Roadmap", "statusColumn": "In Progress" },
                      { "projectId": "org/projects/2", "projectTitle": "Sprint 4", "statusColumn": "Doing" }
                    ]
                  }
                ]
              },
              "notifications": [
                {
                  "id": "n-1",
                  "kind": "predictive_exhaustion",
                  "severity": "warning",
                  "title": "Claude Forecast",
                  "message": "Will exhaust before reset",
                  "createdAt": 1794744000000,
                  "updateCount": 5,
                  "acked": false
                }
              ]
            }
        """.trimIndent()

        val parsed = StatusParser.parseDaemonStatus(sampleJson)
        assertEquals("5.1.0", parsed.version)
        assertEquals(2, parsed.listeningUrls.size)
        assertEquals(65.0, parsed.aggregatePercent!!, 0.01)
        assertEquals(2, parsed.providers.size)
        assertEquals("incompatible_version", parsed.providers[1].availability)
        assertEquals("unknown", parsed.providers[1].windows[0].confidence)
        assertEquals(1, parsed.agents.size)
        assertEquals(240, parsed.historicalAgentsTotal)
        assertTrue(parsed.historicalAgents[0].isZombie)
        assertFalse(parsed.historicalAgents[0].allowedControls.contains("stop"))
        assertEquals(1, parsed.missions.size)
        assertEquals("test_failed", parsed.missions[0].tasks[0].lastFailureCategory)
        assertEquals(1, parsed.approvals.size)
        assertTrue(parsed.approvals[0].canPersistAsMandate)
        assertEquals(1, parsed.mandates.size)
        assertEquals(2, parsed.kanbanTasks[0].projectRefs.size)
        assertEquals(5, parsed.notifications[0].updateCount)

        val nowMs = java.time.Instant.parse("2026-11-15T12:00:00.000Z").toEpochMilli()
        val quotaText = WidgetFormatter.formatQuotaWidgetSummary(parsed, nowMs)
        assertTrue(quotaText.contains("CL 72%"))
        assertTrue(quotaText.contains("AGY Unknown"))
        assertFalse(quotaText.contains("AGY 0%"))

        val agentText = WidgetFormatter.formatAgentWidgetBody(parsed)
        assertTrue(agentText.contains("1 human decision"))
    }

    @Test
    fun parsesAskPairingUriAndRejectsInvalidUris() {
        val uri = "ask://pair?url=http%3A%2F%2F10.8.0.1%3A4848&token=ask_a1b2c3d4_secret123&scopes=read%2Csupervise&label=Pixel&fp=deadbeef"
        val parsed = PairingUriParser.parse(uri)
        assertNotNull(parsed)
        assertEquals("http://10.8.0.1:4848", parsed!!.url)
        assertEquals("ask_a1b2c3d4_secret123", parsed.token)
        assertEquals(listOf("read", "supervise"), parsed.scopes)
        assertEquals("Pixel", parsed.label)

        // Handles terminal line-wrap newlines cleanly
        val wrapped = "ask://pair?url=http%3A%2F%2F10.8.0.1%3A4848\n&token=ask_a1b2c3d4_secret123&scopes=read,approve"
        val wrappedRes = PairingUriParser.parseDetailed(wrapped)
        assertTrue(wrappedRes is PairingParseResult.Success)
        assertEquals(listOf("read", "approve"), (wrappedRes as PairingParseResult.Success).data.scopes)

        // Rejects invalid scheme, missing token, bad URL scheme, and unknown scope
        assertNull(PairingUriParser.parse("https://example.com"))
        assertTrue(PairingUriParser.parseDetailed("ask://pair?url=http%3A%2F%2F10.8.0.1%3A4848") is PairingParseResult.Error)
        assertTrue(PairingUriParser.parseDetailed("ask://pair?url=ftp%3A%2F%2F10.8.0.1&token=ask_12345678_abcd") is PairingParseResult.Error)
        assertTrue(PairingUriParser.parseDetailed("ask://pair?url=http%3A%2F%2F10.8.0.1%3A4848&token=ask_12345678_abcd&scopes=root") is PairingParseResult.Error)
    }

    @Test
    fun classifiesAllErrorCategoriesAndNeverLeaksTokens() {
        val fakeToken = "ask_deadbeef_0123456789abcdef0123456789abcdef"

        val unreach = AskErrorClassifier.classifyException(ConnectException("Failed to connect with Bearer $fakeToken"))
        assertEquals(AskApiErrorCategory.UNREACHABLE, unreach.category)
        assertFalse(unreach.userMessage.contains(fakeToken))

        val timeout = AskErrorClassifier.classifyException(SocketTimeoutException("timeout"))
        assertEquals(AskApiErrorCategory.TIMEOUT, timeout.category)

        val eofRest = AskErrorClassifier.classifyException(ProtocolException("unexpected end of stream"))
        assertEquals(AskApiErrorCategory.STREAM_INTERRUPTED, eofRest.category)
        assertFalse(eofRest.userMessage.contains("unexpected end of stream"))

        val eofSse = AskErrorClassifier.classifyException(EOFException("unexpected end of stream"), isSse = true)
        assertEquals(AskApiErrorCategory.SSE_ERROR, eofSse.category)

        val unauth = AskErrorClassifier.classifyHttpError(401, """{"error":"Missing or invalid authorization token"}""")
        assertEquals(AskApiErrorCategory.HTTP_401_UNAUTHORIZED, unauth.category)

        val revoked = AskErrorClassifier.classifyHttpError(401, """{"error":"API token has been revoked"}""")
        assertEquals(AskApiErrorCategory.TOKEN_EXPIRED_OR_REVOKED, revoked.category)

        val hostReject = AskErrorClassifier.classifyHttpError(403, """{"error":"Forbidden origin or Host header"}""")
        assertEquals(AskApiErrorCategory.HTTP_403_HOST_OR_ORIGIN, hostReject.category)

        val scopeReject = AskErrorClassifier.classifyHttpError(403, """{"error":"Insufficient token scope: requires 'admin'"}""")
        assertEquals(AskApiErrorCategory.HTTP_403_INSUFFICIENT_SCOPE, scopeReject.category)

        // Ensure redactor scrubs ask_* and Bearer tokens from arbitrary error strings
        val leaked = AskErrorClassifier.classifyHttpError(401, """{"error":"Invalid Bearer $fakeToken"}""")
        assertFalse(leaked.userMessage.contains(fakeToken))
        assertFalse(leaked.userMessage.contains("ask_deadbeef"))
    }

    @Test
    fun pairingUriConfiguresRealRestAndSseRequestsAndClassifiesServerRejections() {
        val expectedToken = "ask_cafe1234_99887766554433221100aabbccddeeff"
        val observedStatusAuth = AtomicReference<String?>()
        val observedSseAuth = AtomicReference<String?>()
        val serverMode = AtomicReference("ok")
        val keepServing = AtomicBoolean(true)

        val serverSocket = ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"))
        val port = serverSocket.localPort
        val serverThread = Thread {
            while (keepServing.get()) {
                val sock = try {
                    serverSocket.accept()
                } catch (_: Exception) {
                    break
                }
                try {
                    sock.use { s ->
                        val reader = BufferedReader(InputStreamReader(s.getInputStream(), Charsets.UTF_8))
                        val requestLine = reader.readLine() ?: return@use
                        var authHeader: String? = null
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                            if (line.lowercase().startsWith("authorization:")) {
                                authHeader = line.substringAfter(":").trim()
                            }
                        }
                        val path = requestLine.split(" ").getOrNull(1) ?: "/"
                        val out = s.getOutputStream()
                        if (path.startsWith("/api/v1/events")) {
                            observedSseAuth.set(authHeader)
                            val sseBody = "event: connected\ndata: {\"ok\":true}\n\nevent: status_updated\ndata: {\"version\":\"5.1.1\"}\n\n"
                            val resp = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n$sseBody"
                            out.write(resp.toByteArray(Charsets.UTF_8))
                            out.flush()
                        } else {
                            observedStatusAuth.set(authHeader)
                            val (statusLine, body) = when (serverMode.get()) {
                                "host403" -> "403 Forbidden" to """{"error":"Forbidden origin or Host header"}"""
                                "revoked401" -> "401 Unauthorized" to """{"error":"API token has been revoked"}"""
                                else -> "200 OK" to """{"version":"5.1.1","timestamp":"2026-12-11T17:00:00Z","listeningUrls":["http://127.0.0.1:$port"],"authScopes":["read","supervise"],"providers":[],"agents":[],"missions":[],"approvals":[],"mandates":[],"locks":[],"kanban":{"tasks":[]},"notifications":[]}"""
                            }
                            val bodyBytes = body.toByteArray(Charsets.UTF_8)
                            val head = "HTTP/1.1 $statusLine\r\nContent-Type: application/json\r\nContent-Length: ${bodyBytes.size}\r\nConnection: close\r\n\r\n"
                            out.write(head.toByteArray(Charsets.UTF_8))
                            out.write(bodyBytes)
                            out.flush()
                        }
                    }
                } catch (_: Exception) {
                }
            }
        }
        serverThread.isDaemon = true
        serverThread.start()

        try {
            val baseUrl = "http://127.0.0.1:$port"
            val encodedUrl = URLEncoder.encode(baseUrl, "UTF-8")
            val pairingUri = "ask://pair?url=$encodedUrl&token=$expectedToken&scopes=read%2Csupervise&label=TestPhone"
            val parsed = (PairingUriParser.parseDetailed(pairingUri) as PairingParseResult.Success).data

            val cfg = object : AskConnectionConfig {
                override var daemonUrl: String = parsed.url
                override var daemonToken: String = parsed.token
                override var cachedStatusJson: String? = null
                override var lastSyncEpochMs: Long = 0L
            }
            val client = AskApiClient(cfg)

            // 1. REST status succeeds with paired Bearer token
            val status = client.fetchStatus()
            assertEquals("5.1.1", status.version)
            assertEquals("Bearer $expectedToken", observedStatusAuth.get())

            // 2. SSE stream uses the exact paired URL & Bearer token and delivers events
            val receivedEvents = mutableListOf<Pair<String, String>>()
            val running = AtomicBoolean(true)
            client.streamSseEvents(
                onEvent = { ev, data ->
                    receivedEvents.add(ev to data)
                    if (receivedEvents.size >= 2) running.set(false)
                },
                isRunning = { running.get() },
            )
            assertEquals("Bearer $expectedToken", observedSseAuth.get())
            assertEquals("connected", receivedEvents[0].first)
            assertEquals("status_updated", receivedEvents[1].first)

            // 3. HTTP 403 Host/Origin is classified distinctly
            serverMode.set("host403")
            try {
                client.fetchStatus()
                fail("Expected HTTP 403 Host/Origin error")
            } catch (ex: AskApiException) {
                assertEquals(AskApiErrorCategory.HTTP_403_HOST_OR_ORIGIN, ex.category)
                assertFalse(ex.userMessage.contains(expectedToken))
            }

            // 4. HTTP 401 revoked token is classified distinctly
            serverMode.set("revoked401")
            try {
                client.fetchStatus()
                fail("Expected HTTP 401 revoked token error")
            } catch (ex: AskApiException) {
                assertEquals(AskApiErrorCategory.TOKEN_EXPIRED_OR_REVOKED, ex.category)
                assertFalse(ex.userMessage.contains(expectedToken))
            }
        } finally {
            keepServing.set(false)
            try {
                serverSocket.close()
            } catch (_: Exception) {
            }
        }
    }
}
