package io.github.annonywolfroda.ask

import io.github.annonywolfroda.ask.data.PairingUriParser
import io.github.annonywolfroda.ask.data.StatusParser
import io.github.annonywolfroda.ask.data.WidgetFormatter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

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
    fun parsesAskPairingUri() {
        val uri = "ask://pair?url=http%3A%2F%2F10.8.0.1%3A4848&token=ask_a1b2c3d4_secret123&scopes=read%2Csupervise&label=Pixel&fp=deadbeef"
        val parsed = PairingUriParser.parse(uri)
        assertNotNull(parsed)
        assertEquals("http://10.8.0.1:4848", parsed!!.url)
        assertEquals("ask_a1b2c3d4_secret123", parsed.token)
        assertEquals(listOf("read", "supervise"), parsed.scopes)
        assertEquals("Pixel", parsed.label)
        assertNull(PairingUriParser.parse("https://example.com"))
    }
}
