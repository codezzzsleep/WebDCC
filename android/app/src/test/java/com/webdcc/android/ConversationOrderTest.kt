package com.webdcc.android

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ConversationOrderTest {
    private fun task(id: String, updated: String = id, created: String = id, pinned: Boolean = false) =
        Task(id, obj("title" to id, "workspaceId" to "project", "updatedAt" to updated, "createdAt" to created, "pinned" to pinned))
    private fun ConversationOrder.ids(tasks: List<Task>) = sorted(tasks).map { it.id }

    @Test fun defaultSortRetainsPinnedAndRecentBehaviorWithDeterministicTies() {
        val tasks = listOf(task("a", "1"), task("c", "2"), task("p", "0", pinned = true), task("b", "2"))
        assertEquals(listOf("p", "c", "b", "a"), ConversationOrder().ids(tasks))
    }
    @Test fun aDragFromRecentCapturesTheShownOrderAndMovesInEitherDirection() {
        val tasks = listOf(task("a"), task("b"), task("c"), task("d"))
        val moved = ConversationOrder().reordered(tasks, listOf("b", "d", "c", "a"))
        assertTrue(moved.manual)
        assertEquals(listOf("b", "d", "c", "a"), moved.ids(tasks))
        assertEquals(listOf("a", "b", "d", "c"), moved.reordered(tasks, listOf("a", "b", "d", "c")).ids(tasks))
    }
    @Test fun filteredReorderingChangesVisibleSlotsWithoutDisturbingHiddenRows() {
        val tasks = listOf("a", "hidden-one", "b", "hidden-two", "c").map { task(it) }
        val order = ConversationOrder(true, tasks.map { it.id })
        assertEquals(listOf("c", "hidden-one", "a", "hidden-two", "b"),
            order.reordered(tasks, listOf("c", "a", "b")).ids(tasks))
    }
    @Test fun manualOrderSurvivesRepliesAndAppendsNewConversationsByCreationRatherThanActivity() {
        val order = ConversationOrder(true, listOf("b", "a"))
        val tasks = listOf(task("a", "999"), task("new-later", "0", "4"), task("b", "1"), task("new-earlier", "9999", "3"))
        assertEquals(listOf("b", "a", "new-earlier", "new-later"), order.ids(tasks))
        assertEquals(listOf("b", "a", "new-earlier", "new-later"), order.ids(tasks.reversed()))
    }
    @Test fun switchingToRecentDoesNotEraseTheRememberedManualOrder() {
        val tasks = listOf(task("a"), task("b"), task("c"))
        val manual = ConversationOrder().withMode(true, tasks).reordered(tasks, listOf("b", "a", "c"))
        val recent = manual.withMode(false, tasks)
        assertEquals(listOf("c", "b", "a"), recent.ids(tasks))
        assertEquals(listOf("b", "a", "c"), recent.withMode(true, tasks).ids(tasks))
    }
    @Test fun pinnedRowsStayAtTheTopAndInvalidOrStaleIdsCannotDropExistingConversations() {
        val tasks = listOf(task("a"), task("p", pinned = true), task("b"))
        val order = ConversationOrder(true, listOf("removed", "a", "p", "b"))
        assertEquals(listOf("p", "a", "b"), order.ids(tasks))
        assertEquals(listOf("p", "b", "a"), order.reordered(tasks, listOf("b", "b", "missing", "p", "a")).ids(tasks))
    }
    @Test fun cacheRoundTripKeepsProjectAndArchiveScopesDistinctAndMigratesOldCaches() {
        assertTrue(ConversationOrder.readMap(null).isEmpty())
        val current = ConversationOrder.scope("project/一", false)
        val archived = ConversationOrder.scope("project/一", true)
        val other = ConversationOrder.scope("project/二", false)
        val orders = mapOf(current to ConversationOrder(true, listOf("b", "a")),
            archived to ConversationOrder(true, listOf("x")), other to ConversationOrder(false, listOf("z")))
        assertEquals(orders, ConversationOrder.readMap(JSONObject(ConversationOrder.writeMap(orders).toString())))
        assertEquals(ConversationOrder(true, listOf("a", "b")), ConversationOrder.parse(obj("manual" to true,
            "ids" to JSONArray(listOf("a", "", "a", JSONObject.NULL, 7, "b")))))
        assertEquals(ConversationOrder(), ConversationOrder.parse(JSONObject()))
    }
}
