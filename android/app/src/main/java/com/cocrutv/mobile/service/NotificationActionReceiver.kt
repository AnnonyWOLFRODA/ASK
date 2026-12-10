package com.cocrutv.mobile.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationManagerCompat
import com.cocrutv.mobile.data.CocrutvApiClient
import com.cocrutv.mobile.data.ConfigPrefs
import com.cocrutv.mobile.widget.AgentWidgetProvider
import com.cocrutv.mobile.widget.QuotaWidgetProvider
import java.util.concurrent.Executors

class NotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        val agentId = intent.getStringExtra(EXTRA_AGENT_ID) ?: ""
        val notifId = intent.getIntExtra(EXTRA_NOTIF_ID, -1)

        if (notifId >= 0) {
            NotificationManagerCompat.from(context).cancel(notifId)
        }

        executor.execute {
            val client = CocrutvApiClient(ConfigPrefs(context))
            try {
                when (action) {
                    ACTION_APPROVE -> if (agentId.isNotBlank()) client.agentAction(agentId, "approve")
                    ACTION_REJECT -> if (agentId.isNotBlank()) client.agentAction(agentId, "reject")
                    ACTION_STOP_AGENT -> if (agentId.isNotBlank()) client.agentAction(agentId, "stop")
                    ACTION_REFRESH -> client.triggerRefresh()
                }
                client.fetchStatus()
            } catch (_: Exception) {
            }
            QuotaWidgetProvider.refreshAll(context)
            AgentWidgetProvider.refreshAll(context)
        }
    }

    companion object {
        const val ACTION_APPROVE = "com.cocrutv.mobile.ACTION_APPROVE"
        const val ACTION_REJECT = "com.cocrutv.mobile.ACTION_REJECT"
        const val ACTION_STOP_AGENT = "com.cocrutv.mobile.ACTION_STOP_AGENT"
        const val ACTION_REFRESH = "com.cocrutv.mobile.ACTION_REFRESH"
        const val EXTRA_AGENT_ID = "agent_id"
        const val EXTRA_NOTIF_ID = "notif_id"
        private val executor = Executors.newSingleThreadExecutor()
    }
}
