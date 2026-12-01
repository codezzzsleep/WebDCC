package com.webdcc.android

import com.webdcc.todo.PlanningSelection

/** Uses actual allowed native catalogue entries; never substitutes execution permission for planning. */
fun todoPlanningSelection(s: AppState): PlanningSelection {
    require(s.connection == "online") { "连接恢复后即可整理，原话会保存在手机上。" }
    require(s.project?.archived != true) { "这个项目已归档，请先恢复；也可以选择自定义接口在手机上整理。" }
    val chosen = s.selection
    val agent = s.agents.find { it.id == chosen.agent && it.installed }
        ?: throw IllegalArgumentException("当前 Agent 不可用，请从模型与思考中切换。")
    val accepted = when (chosen.agent) {
        "codex" -> listOf(":read-only", "read-only")
        "claude-code" -> listOf("plan")
        "dsh" -> listOf("read-only")
        else -> emptyList()
    }
    val mode = accepted.firstOrNull { id -> agent.modes.any { it.str("id") == id && it.optBoolean("allowed", true) && it.optBoolean("implemented", true) } }
        ?: throw IllegalArgumentException("当前 Agent 没有提供可用的规划权限，请切换 Agent 或手动创建待办。")
    val effort = chosen.effort.takeIf { it in s.reasoningFor(chosen.agent, chosen.providerId, chosen.model).values }
    return PlanningSelection(chosen.agent, chosen.model.ifBlank { null }, effort, chosen.providerId, mode)
}
