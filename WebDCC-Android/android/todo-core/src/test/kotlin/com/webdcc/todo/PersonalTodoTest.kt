package com.webdcc.todo

import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class PersonalTodoTest {
    private val plan = TodoPlan("Plan", items = listOf(TodoItem("t1", "Task", status = TodoStatus.DONE)))
    private fun old(id: String = "same") = TodoSnapshot(boards = listOf(TodoBoard(id,"Original",plan,1,2)), draft = TodoDraft(id="draft", originalText="Keep original", requestId="request-1", phase=DraftPhase.WAITING, requestPrompt="Frozen prompt", planningConversation=ConversationRef("session")))
    @Test fun personalIdentityDoesNotRequireAWebServer() {
        assertTrue(TodoScope.PERSONAL.isPersonal)
        assertFalse(TodoScope("https://one.invalid","project").isPersonal)
        assertThrows(IllegalArgumentException::class.java) { TodoScope("local://arbitrary","project") }
    }
    @Test fun aiStillBuildsOneEditablePlanWithDependenciesForBothViews() = runBlocking {
        var text:String?=null
        var calls=0
        val host=object:TodoHost {
            override suspend fun plan(request:PlanningRequest):PlanningReply {
                calls++;assertTrue(request.scope.isPersonal)
                assertTrue(request.prompt.contains("不执行计划"))
                return PlanningReply.Complete("""{"schemaVersion":1,"title":"发布准备","summary":"保留依赖","tasks":[{"id":"t1","title":"确认需求","dependsOn":[]},{"id":"t2","title":"实现功能","dependsOn":["t1"]}],"questions":[]}""")
            }
            override fun openConversation(conversation:ConversationRef) {}
        }
        val storage=object:TodoStorage{override suspend fun read()=text;override suspend fun write(value:String){text=value}}
        val c=TodoController(TodoScope.PERSONAL,storage,host);c.load();c.startDraft();c.updateInput("先确认需求再实现功能");c.organize()
        assertEquals(DraftPhase.READY,c.state.value.snapshot.draft!!.phase)
        c.saveDraft();val saved=c.state.value.snapshot.boards.single().plan
        assertEquals(listOf("t1"),saved.items.last().dependsOn)
        assertEquals(listOf(listOf("t1"),listOf("t2")),TodoRules.layers(saved.items).map{it.map{task->task.id}})
        assertEquals(saved,TodoCodec.decodeSnapshot(text!!).boards.single().plan)
        assertEquals(1,calls)
    }
    @Test fun collidingIdsFromDifferentProjectsAndServersRemainDistinct() {
        val merged=TodoMigration.merge(TodoSnapshot(),listOf(LegacyTodos("a".repeat(64),old()),LegacyTodos("b".repeat(64),old())))
        assertEquals(2,merged.boards.size);assertEquals(2,merged.allDrafts.size)
        assertEquals(2,merged.boards.map{it.id}.distinct().size)
        assertTrue(merged.boards.all{it.plan.items.single().status==TodoStatus.DONE})
        assertTrue(merged.allDrafts.all{it.requestId=="request-1" && it.requestPrompt=="Frozen prompt"})
        assertEquals(merged,TodoCodec.decodeSnapshot(TodoCodec.encodeSnapshot(merged)))
    }
    @Test fun importingAgainCannotResurrectDeletedPlansOrDuplicateDrafts() {
        val entry=LegacyTodos("a".repeat(64),old())
        val once=TodoMigration.merge(TodoSnapshot(),listOf(entry))
        val deleted=once.copy(boards=emptyList())
        assertEquals(deleted,TodoMigration.merge(deleted,listOf(entry)))
    }
    @Test fun unsubmittedImportedDraftCanChooseANewModelWhileKeepingSourceProvenance() {
        val entry=old().copy(draft=TodoDraft(id="d",originalText="Idea",source=ConversationRef("source")))
        val d=TodoMigration.merge(TodoSnapshot(),listOf(LegacyTodos("a".repeat(64),entry))).draft!!
        assertNull(d.context);assertEquals("a".repeat(64),d.source!!.legacyScopeHash)
    }
    @Test fun switchingImportedDraftsPreservesBothOriginalRequests() = runBlocking {
        val merged=TodoMigration.merge(TodoSnapshot(),listOf(LegacyTodos("a".repeat(64),old()),LegacyTodos("b".repeat(64),old())))
        var text=TodoCodec.encodeSnapshot(merged)
        val c=TodoController(TodoScope.PERSONAL,object:TodoStorage { override suspend fun read()=text;override suspend fun write(value:String){text=value} },null)
        c.load();val second=merged.pendingDrafts.single().id;c.activateDraft(second)
        assertEquals(second,c.state.value.snapshot.draft!!.id)
        assertEquals(2,c.state.value.snapshot.allDrafts.size)
        assertTrue(c.state.value.snapshot.allDrafts.all{it.requestId=="request-1"})
        c.attachPlanningScope("request-1",TodoScope("https://original.invalid","w"))
        assertEquals("https://original.invalid",c.state.value.snapshot.draft!!.context!!.scope!!.serverOrigin)
    }
    @Test fun savingAnImportedPlanKeepsOriginalConversationRouting() = runBlocking {
        var text=TodoCodec.encodeSnapshot(TodoMigration.merge(TodoSnapshot(),listOf(LegacyTodos("a".repeat(64),old().copy(draft=old().draft!!.copy(phase=DraftPhase.READY,plan=plan))))))
        val c=TodoController(TodoScope.PERSONAL,object:TodoStorage{override suspend fun read()=text;override suspend fun write(value:String){text=value}},null)
        c.load();c.saveDraft();val saved=c.state.value.snapshot.boards.first()
        assertEquals("a".repeat(64),saved.context!!.legacyScopeHash)
        assertEquals("request-1",saved.planningRequestId)
    }
}
