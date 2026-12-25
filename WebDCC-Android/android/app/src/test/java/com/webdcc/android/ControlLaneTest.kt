package com.webdcc.android

import kotlinx.coroutines.*
import okhttp3.mockwebserver.*
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class ControlLaneTest {
    @Test fun changingPagesCancelsDisplayReadsButPreservesExplicitBackgroundWork()=runBlocking {
        val entered=CountDownLatch(2);val server=MockWebServer()
        server.dispatcher=object:Dispatcher(){override fun dispatch(r:RecordedRequest):MockResponse{
            entered.countDown();return MockResponse().setHeader("Content-Type","application/json").setBody("{}").setBodyDelay(500,TimeUnit.MILLISECONDS)
        }}
        server.start();val api=MobileApi(server.url("/").toString(),"controlled-cookie")
        try {
            val background=async(Dispatchers.IO){runCatching{api.json("/api/sessions/planning/events")}}
            val display=async(Dispatchers.IO){runCatching{api.json("/api/sessions/old/events",visibleRead=true)}}
            assertTrue(entered.await(5,TimeUnit.SECONDS));api.cancelSessionReadsExcept("new")
            assertTrue(background.await().isSuccess);assertTrue(display.await().isFailure)
        }finally{api.close();server.shutdown()}
    }
    @Test fun saturatedHistoryReadsDoNotOccupyTheCommandLane()= runBlocking {
        val reads=CountDownLatch(5);val server=MockWebServer()
        server.dispatcher=object:Dispatcher(){override fun dispatch(r:RecordedRequest):MockResponse{
            if(r.path!!.startsWith("/slow")){reads.countDown();return MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)}
            return MockResponse().setHeader("Content-Type","application/json").setBody("{\"ok\":true,\"value\":{\"turnId\":\"t\"}}")
        }}
        server.start();val api=MobileApi(server.url("/").toString(),"controlled-cookie")
        val jobs=(0 until 20).map{launch(Dispatchers.IO){runCatching{api.json("/slow?id=$it")}}}
        try {
            assertTrue(reads.await(5,TimeUnit.SECONDS))
            val reply=withTimeout(2000){api.command(obj("op" to "send","clientCommandId" to "stable","sessionId" to "s","text" to "hello"))}
            assertEquals("t",reply.str("turnId"));assertTrue(api.client.dispatcher.queuedCallsCount()>0)
        }finally{jobs.forEach{it.cancel()};jobs.joinAll();api.close();server.shutdown()}
    }
}
