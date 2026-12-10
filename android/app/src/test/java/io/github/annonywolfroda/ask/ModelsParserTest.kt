package io.github.annonywolfroda.ask

import io.github.annonywolfroda.ask.data.StatusParser
import io.github.annonywolfroda.ask.data.WidgetFormatter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ModelsParserTest {
    @Test
    fun parsesDaemonStatusAndFormatsWidgets() {
        val sampleJson = """
            {
              "version": "5.0.0",
              "timestamp": "2026-11-15T12:00:00.000Z",
              "aggregate": { "mode": "average", "percent": 65.0 },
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
                    "windows": [
                      {
                        "key": "5h",
                        "label": "5-Hour",
                        "scope": "short",
                        "percent": 72.4,
                        "resetsAt": "2026-11-15T14:30:00.000Z",
                        "secondary": false,
                        "burnRatePerHour": 18.5,
                        "willExhaustBeforeReset": true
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
                  { "id": "COCRU-18", "title": "Native SQLite", "status": "done", "source": "local" }
                ]
              },
              "notifications": [
                { "id": "n-1", "kind": "intervention_required", "severity": "critical", "title": "Approval", "message": "Confirm?", "createdAt": 1794744000000, "acked": false }
              ]
            }
        """.trimIndent()

        val parsed = StatusParser.parseDaemonStatus(sampleJson)
        assertEquals("5.0.0", parsed.version)
        assertEquals(65.0, parsed.aggregatePercent!!, 0.01)
        assertEquals(1, parsed.providers.size)
        assertEquals("Max", parsed.providers[0].plan)
        assertTrue(parsed.providers[0].windows[0].willExhaustBeforeReset)
        assertEquals(1, parsed.agents.size)
        assertNotNull(parsed.agents[0].pendingApproval)
        assertEquals(42L, parsed.locks[0].fencingToken)
        assertEquals("COCRU-18", parsed.kanbanTasks[0].id)
        assertEquals(1, parsed.notifications.size)

        val nowMs = java.time.Instant.parse("2026-11-15T12:00:00.000Z").toEpochMilli()
        val quotaText = WidgetFormatter.formatQuotaWidgetSummary(parsed, nowMs)
        assertTrue(quotaText.contains("CL 72%"))
        assertTrue(quotaText.contains("2h 30m"))

        val agentText = WidgetFormatter.formatAgentWidgetBody(parsed)
        assertTrue(agentText.contains("Codex CLI"))
        assertTrue(agentText.contains("waiting_approval"))
    }
}
