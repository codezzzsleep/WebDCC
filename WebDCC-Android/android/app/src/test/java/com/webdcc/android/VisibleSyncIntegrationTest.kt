package com.webdcc.android

import androidx.lifecycle.ViewModelStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.Response
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk=[28])
class VisibleSyncIntegrationTest {
    private val main=StandardTestDispatcher()
    private val requests=CopyOnWriteArrayList<String>()
    private val messages=CopyOnWriteArrayList<JSONObject>()
    private val commands=CopyOnWriteArrayList<JSONObject>()
    private val pong=CountDownLatch(1)
    private lateinit var vm:MobileViewModel
    private lateinit var server:MockWebServer
    private lateinit var api:MobileApi
    private val owners=ViewModelStore()
    @Volatile private var peer:WebSocket?=null
    @Volatile private var allowSocket=true
    @Volatile private var delayedSession=""
    private val state get()=vm.state as MutableStateFlow<AppState>
    private fun json(body:JSONObject)=MockResponse().setHeader("Content-Type","application/json").setBody(body.toString())
    private fun pump(until:()->Boolean) {
        val end=System.nanoTime()+TimeUnit.SECONDS.toNanos(10)
        while(!until() && System.nanoTime()<end){main.scheduler.advanceTimeBy(50);main.scheduler.runCurrent();Thread.sleep(5)}
        main.scheduler.runCurrent();assertTrue("Timed out; connection=${vm.state.value.connection}, error=${vm.state.value.actionError}",until())
    }
    @Before fun setup() {
        Dispatchers.setMain(main)
        server=MockWebServer()
        server.dispatcher=object:Dispatcher(){override fun dispatch(r:RecordedRequest):MockResponse{
            val path=r.path.orEmpty();requests+=path
            if(path=="/api/ws")return if(!allowSocket)MockResponse().setResponseCode(503) else MockResponse().withWebSocketUpgrade(object:WebSocketListener(){
                override fun onOpen(ws:WebSocket,response:Response){peer=ws}
                override fun onMessage(ws:WebSocket,text:String){val frame=JSONObject(text);messages+=frame
                    when(frame.str("op")){
                        "hello"->if(frame.str("feedEpoch")!="epoch-1"){
                            ws.send(obj("op" to "feed-reset","epoch" to "epoch-1").toString())
                            repeat(20){n->ws.send(obj("op" to "feed","sessionId" to "s$n","feedSeq" to n+1,"patch" to obj("title" to "task$n","workspaceId" to "w","agent" to "codex","status" to "running","created" to true)).toString())}
                        }
                        "subscribe"->frame.items("subscribe").forEach { ws.send(obj("op" to "snapshot","sessionId" to it.str("sessionId"),"items" to JSONArray()).toString()) }
                        "pong"->pong.countDown()
                    }
                }
            })
            if(path=="/api/commands"){
                val command=JSONObject(r.body.readUtf8()).getJSONObject("command");commands+=command
                return json(obj("ok" to true,"value" to if(command.str("op")=="create-session")obj("sessionId" to "new") else obj("turnId" to "sent-turn")))
            }
            val id=path.removePrefix("/api/sessions/").substringBefore('/').substringBefore('?')
            if(path.contains("/events?"))return json(obj("events" to JSONArray(listOf(obj("sessionId" to id,"seq" to 10,"turnId" to "t","itemKey" to "input","kind" to "user.message","data" to obj("text" to "start")))),"hasMore" to false)).apply { if(id==delayedSession)setBodyDelay(3,TimeUnit.SECONDS) }
            if(path.contains("/pending-approvals"))return json(obj("sessionId" to id,"throughSeq" to 10,"events" to JSONArray()))
            if(path.startsWith("/api/sessions/") && !path.contains("/draft") && !path.endsWith("/use"))return json(obj("id" to id,"workspaceId" to "w","agent" to "codex","lastSeq" to 10,"status" to "running","snapshot" to JSONArray()))
            return json(obj("text" to "","revision" to 0,"entries" to JSONArray()))
        }}
        server.start()
        api=MobileApi(server.url("/").toString(),"wdcc-auth=fixture")
        vm=MobileViewModel(RuntimeEnvironment.getApplication());owners.put("vm",vm)
        MobileViewModel::class.java.getDeclaredField("api").apply{isAccessible=true}.set(vm,api)
        state.value=AppState(route="home",address=api.origin,projectId="w",projects=listOf(Project("w","workspace","/fixture")),agents=listOf(AgentInfo("codex",obj("installed" to true))))
        MobileViewModel::class.java.getDeclaredMethod("openSocket").apply{isAccessible=true}.invoke(vm)
        pump{vm.state.value.tasks.size==20 && messages.any{it.str("op")=="hello"}}
    }
    @After fun teardown(){owners.clear();main.scheduler.runCurrent();Dispatchers.resetMain();server.shutdown()}
    @Test fun twentyTaskBurstDoesNotLoadAnyHiddenHistoryOrStarveHeartbeat() {
        val ws=peer!!
        repeat(20000){n->ws.send(obj("op" to "feed","sessionId" to "s${n%20}","feedSeq" to n+100,"patch" to obj("model" to "m$n","status" to "running")).toString())}
        ws.send(obj("op" to "ping").toString())
        // Deliberately do not pump Android's main dispatcher while the network is busy.
        assertTrue("Heartbeat must bypass the UI queue",pong.await(10,TimeUnit.SECONDS))
        pump{vm.state.value.tasks["s19"]?.model=="m19999"}
        assertEquals("online",vm.state.value.connection);assertTrue(vm.state.value.threads.isEmpty())
        assertFalse(requests.any{it.contains("/events") || it.contains("/pending-approvals")})
        assertTrue(messages.filter{it.str("op")=="hello"}.all{it.items("subscribe").isEmpty()})
        println("SYNC_FIXTURE tasks=20 feed_updates=20000 hidden_history_requests=${requests.count{it.contains("/events")}} heartbeat_without_ui=true connection=${vm.state.value.connection}")
    }
    @Test fun leavingAConversationUnsubscribesAndReconnectDoesNotRequestItsHistory() {
        vm.openTask("s0");pump{messages.any{it.str("op")=="subscribe" && it.items("subscribe").any{row->row.str("sessionId")=="s0"}}}
        assertEquals(1,requests.count{it.startsWith("/api/sessions/s0/events?")})
        vm.back();pump{messages.any{it.str("op")=="unsubscribe" && it.getJSONArray("sessionIds").toString().contains("s0")}}
        peer!!.send(obj("op" to "event","event" to obj("sessionId" to "s0","seq" to 99999,"turnId" to "late","itemKey" to "late","kind" to "assistant.message","data" to obj("text" to "late"))).toString())
        peer!!.close(1001,"fixture reconnect")
        pump{messages.count{it.str("op")=="hello"}>=2}
        val hello=messages.last{it.str("op")=="hello"};assertEquals("epoch-1",hello.str("feedEpoch"));assertTrue(hello.items("subscribe").isEmpty())
        assertTrue(vm.state.value.threads["s0"]!!.afterSeq<99999)
        assertEquals(1,requests.count{it.startsWith("/api/sessions/s0/events?")})
        println("SYNC_FIXTURE left_session_unsubscribed=true resumed_feed_epoch=${hello.str("feedEpoch")} history_reads=${requests.count{it.startsWith("/api/sessions/s0/events?")}} late_body_ignored=true")
    }
    @Test fun newTaskAndMessageUseHttpWhileRealtimeIsUnavailable() {
        allowSocket=false;peer!!.close(1001,"fixture offline websocket")
        pump{vm.state.value.connection!="online"}
        vm.newTask();vm.editDraft("send while websocket reconnects");vm.send()
        pump{commands.any{it.str("op")=="send"}}
        assertEquals(1,commands.count{it.str("op")=="create-session"});assertEquals(1,commands.count{it.str("op")=="send"})
        assertEquals("send while websocket reconnects",commands.single{it.str("op")=="send"}.str("text"))
        assertTrue(commands.all{it.str("clientCommandId").isNotBlank()})
        println("SYNC_FIXTURE websocket_unavailable=true create_commands=${commands.count{it.str("op")=="create-session"}} send_commands=${commands.count{it.str("op")=="send"}} stable_request_ids=true")
    }
    @Test fun navigatingAwayCancelsSlowBodyReadAndCannotSubscribeTheOldPageLater() {
        delayedSession="s0";vm.openTask("s0")
        pump{requests.any{it.startsWith("/api/sessions/s0/events?")}}
        vm.openTask("s1")
        pump{messages.any{it.str("op")=="subscribe" && it.items("subscribe").any{row->row.str("sessionId")=="s1"}} && api.client.dispatcher.runningCalls().none{it.request().url.encodedPath=="/api/sessions/s0/events"}}
        assertFalse(messages.any{it.str("op")=="subscribe" && it.items("subscribe").any{row->row.str("sessionId")=="s0"}})
        assertEquals("s1",vm.state.value.visibleSessionId)
        println("SYNC_FIXTURE slow_old_body_read_cancelled=true old_page_resubscribed=false active_session=s1")
    }
}
