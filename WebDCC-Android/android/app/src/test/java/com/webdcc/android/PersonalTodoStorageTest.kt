package com.webdcc.android

import androidx.lifecycle.ViewModelStore
import com.webdcc.todo.*
import com.webdcc.todo.android.AndroidTodoStorage
import com.webdcc.todo.android.PersonalTodoStorage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import org.junit.*
import org.junit.Assert.*
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk=[28])
class PersonalTodoStorageTest {
    private val app get() = RuntimeEnvironment.getApplication()
    private val main = StandardTestDispatcher()
    private val owners = ViewModelStore()
    private fun snapshot(title:String) = TodoSnapshot(boards=listOf(TodoBoard("same","Original",TodoPlan(title,items=listOf(TodoItem("t1","Task"))),1,2)),draft=TodoDraft(id="same-draft",originalText=title))
    @Before fun setup() { Dispatchers.setMain(main);File(app.filesDir,"todo-v1").deleteRecursively();File(app.filesDir,"todo-v2").deleteRecursively() }
    @After fun cleanup() { owners.clear();main.scheduler.runCurrent();Dispatchers.resetMain() }
    @Test fun allOldProjectsAreImportedOnceAndOriginalFilesRemainUnchanged() = runBlocking {
        val one=TodoScope("https://one.invalid","p1");val two=TodoScope("https://two.invalid","p2")
        val a=TodoCodec.encodeSnapshot(snapshot("First"));val b=TodoCodec.encodeSnapshot(snapshot("Second"))
        AndroidTodoStorage(app,one).write(a);AndroidTodoStorage(app,two).write(b)
        val storage=PersonalTodoStorage(app);val merged=TodoCodec.decodeSnapshot(storage.read()!!)
        assertEquals(setOf("First","Second"),merged.boards.map{it.plan.title}.toSet());assertEquals(2,merged.allDrafts.size)
        assertEquals(a,AndroidTodoStorage(app,one).read());assertEquals(b,AndroidTodoStorage(app,two).read())
        storage.write(TodoCodec.encodeSnapshot(merged.copy(boards=emptyList())))
        assertTrue(TodoCodec.decodeSnapshot(storage.read()!!).boards.isEmpty())
    }
    @Test fun damagedLegacyFileCannotOverwriteExistingPersonalData() = runBlocking {
        val storage=PersonalTodoStorage(app);val before=TodoCodec.encodeSnapshot(snapshot("Personal"));storage.write(before)
        val file=File(app.filesDir,"todo-v1/${"a".repeat(64)}.json");file.parentFile!!.mkdirs();file.writeText("{broken")
        try { storage.read();fail("Must surface migration failure") } catch (_:IllegalArgumentException) {}
        assertEquals(before,File(app.filesDir,"todo-v2/personal.json").readText());assertEquals("{broken",file.readText())
    }
    @Test fun legacyAtomicBackupIsRecoveredBeforeImport() = runBlocking {
        val scope=TodoScope("https://one.invalid","w");val storage=AndroidTodoStorage(app,scope);val before=TodoCodec.encodeSnapshot(snapshot("Backup"));storage.write(before)
        val file=File(app.filesDir,"todo-v1/${directHash(scope.key)}.json");assertTrue(file.renameTo(File(file.path+".bak")))
        assertEquals("Backup",TodoCodec.decodeSnapshot(PersonalTodoStorage(app).read()!!).boards.single().plan.title)
    }
    @Test fun unboundPhoneCanCreateAndPersistAManualPlan() = runBlocking {
        val vm=MobileViewModel(app);owners.put("vm",vm);vm.openTodos();val c=vm.todoController();c.load();c.startDraft();c.updateInput("Personal idea");c.makeManualPlan("Offline");c.saveDraft()
        assertEquals("todo",vm.state.value.route);assertEquals("",vm.state.value.address)
        assertEquals("Offline",TodoCodec.decodeSnapshot(PersonalTodoStorage(app).read()!!).boards.single().plan.title)
    }
    @Test fun changingServerOrProjectKeepsTheSameCollectionAndDraft() = runBlocking {
        val vm=MobileViewModel(app);owners.put("vm",vm);val c=vm.todoController("one");c.load();c.startDraft();c.updateInput("Keep this draft")
        val state=vm.state as MutableStateFlow<AppState>;state.value=state.value.copy(address="https://two.invalid",projectId="another")
        vm.openTodos();assertSame(c,vm.todoController("another"));assertEquals("Keep this draft",vm.todoController().state.value.snapshot.draft!!.originalText)
        assertEquals("another",vm.state.value.projectId)
    }
    @Test fun localTodoNotificationOpensWithoutServerBinding() = runBlocking {
        val vm=MobileViewModel(app);owners.put("vm",vm);val c=vm.todoController();c.load();c.startDraft();val draft=c.state.value.snapshot.draft!!
        TodoNotificationIndex(app).record(TodoScope.PERSONAL_ORIGIN,"direct-fixture",TodoScope.PERSONAL_WORKSPACE,draft.id)
        vm.openNotification(TodoScope.PERSONAL_ORIGIN,"direct-fixture")
        val end=System.nanoTime()+5_000_000_000L
        while(vm.state.value.todoOpenDraftId!=draft.id && System.nanoTime()<end){main.scheduler.runCurrent();Thread.sleep(5)}
        assertEquals("todo",vm.state.value.route);assertEquals(draft.id,vm.state.value.todoOpenDraftId);assertEquals("",vm.state.value.address)
    }
    private suspend fun checkLegacyNotification(personal: Boolean) {
        val legacy=TodoScope("https://removed.invalid","old-workspace")
        val old=snapshot("Legacy notification")
        val ready=old.copy(draft=old.draft!!.copy(requestId="legacy-request",phase=DraftPhase.READY,plan=old.boards.single().plan,requestPrompt="Frozen prompt"))
        AndroidTodoStorage(app,legacy).write(TodoCodec.encodeSnapshot(ready))
        val vm=MobileViewModel(app);owners.put("vm",vm);val c=vm.todoController();c.load();val draft=c.state.value.snapshot.draft!!
        TodoNotificationIndex(app).record(legacy.serverOrigin,"direct-legacy",legacy.workspaceId,if(personal)draft.id else "same-draft",personalCollection=personal)
        vm.openNotification(legacy.serverOrigin,"direct-legacy")
        val end=System.nanoTime()+5_000_000_000L
        while(vm.state.value.todoOpenDraftId!=draft.id && System.nanoTime()<end){main.scheduler.runCurrent();Thread.sleep(5)}
        assertEquals("todo",vm.state.value.route);assertEquals(draft.id,vm.state.value.todoOpenDraftId);assertEquals("",vm.state.value.address)
    }
    @Test fun oldScopedNotificationFindsTheMigratedDraftWithoutRebinding() = runBlocking { checkLegacyNotification(false) }
    @Test fun resumedOldRequestNotificationUsesTheNewPersonalPlanId() = runBlocking { checkLegacyNotification(true) }

}
