package com.webdcc.android

import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test

class ServerProfilesTest {
    private fun record(origin: String, cookie: String = "encrypted-$origin") = ServerRecord(origin, "$origin/", defaultServerName(origin), cookie, "opaque-iv", Long.MAX_VALUE, 10)
    private fun invalid(block: () -> Unit) { try { block(); fail("expected rejection") } catch (_: IllegalArgumentException) {} }
    @Test fun `legacy migration preserves the exact address and encrypted cookie tuple`() {
        val address = "http://computer.example.test:8080/"
        val migrated = ServerBook.migrate(address, "opaque-ciphertext", "opaque-nonce", 1234)
        val saved = ServerBook.parse(migrated.json()).selected()!!
        assertEquals(address, saved.address); assertEquals("opaque-ciphertext", saved.cookie); assertEquals("opaque-nonce", saved.iv); assertEquals(1234, saved.expires)
        assertEquals("http://computer.example.test:8080", migrated.active)
    }
    @Test fun `binding a second server preserves the first credentials and duplicate rebinding preserves its name`() {
        val a = record("http://a.test"); val b = record("http://b.test")
        val book = ServerBook().put(a).put(b).rename(b.origin, "Office")
        val updated = book.put(b.copy(cookie = "new-encrypted-cookie", addedAt = 100))
        assertEquals(2, updated.records.size); assertEquals(a, updated.records.first()); assertEquals("Office", updated.selected()!!.name); assertEquals(10, updated.selected()!!.addedAt)
        assertEquals("new-encrypted-cookie", updated.selected()!!.cookie)
    }
    @Test fun `switching changes only selection and never copies a server credential into another record`() {
        val book = ServerBook().put(record("http://a.test")).put(record("http://b.test"))
        val a = book.select("http://a.test"); assertEquals(book.records, a.records)
        assertEquals("encrypted-http://a.test", a.selected()!!.cookie)
        assertEquals("encrypted-http://b.test", a.select("http://b.test").selected()!!.cookie)
    }
    @Test fun `removing a binding retains other profiles and an empty saved book cannot resurrect legacy data`() {
        val a = record("http://a.test"); val b = record("http://b.test")
        val book = ServerBook().put(a).put(b)
        assertEquals(a, book.remove(b.origin).selected()); assertEquals(b, book.remove(a.origin).selected())
        val empty = ServerBook.parse(book.remove(a.origin).remove(b.origin).json()); assertTrue(empty.records.isEmpty()); assertEquals("", empty.active)
    }
    @Test fun `registry parsing rejects mismatched origin duplicates and invalid active identities`() {
        val a = record("http://a.test")
        invalid { ServerBook.parse(obj("version" to 1, "active" to a.origin, "servers" to JSONArray(listOf(a.json().put("origin", "http://b.test")))).toString()) }
        invalid { ServerBook.parse(ServerBook(a.origin, listOf(a, a)).json()) }
        invalid { ServerBook.parse(ServerBook("http://missing.test", listOf(a)).json()) }
    }
    @Test fun `capacity is bounded while an existing binding can still refresh its credentials`() {
        var book = ServerBook(); repeat(32) { book = book.put(record("http://s$it.test")) }
        invalid { book.put(record("http://overflow.test")) }; assertEquals(32, book.records.size)
        assertEquals(32, book.put(record("http://s0.test", "replacement")).records.size)
        assertFalse(book.toString().contains("replacement"))
    }
    @Test fun `archive tabs and search cannot leak archived projects into active choices`() {
        val projects = listOf(Project.parse(obj("id" to "a", "name" to "root", "path" to "/root")), Project.parse(obj("id" to "b", "name" to "root-old", "path" to "/root/old", "archived" to true)))
        assertEquals(listOf("a"), projectChoices(projects, false, "root").map { it.id })
        assertEquals(listOf("b"), projectChoices(projects, true, "root").map { it.id })
        assertTrue(projectChoices(projects, false, "old").isEmpty())
    }
    @Test fun `one server completion cannot consume another server event cursor with the same session id`() {
        val a = AlertWatch("same-id", "A", "running"); val b = AlertWatch("same-id", "B", "running")
        a.merge(listOf(Event("same-id", 2, "same-turn", "end", "turn.completed", obj("status" to "completed"))))
        a.consume(a.nextAlert()!!); assertFalse(a.active); assertTrue(b.active); assertEquals(0, b.after); assertEquals(0, b.notifiedThrough)
        assertNotEquals(TaskNotifications.key("http://a.test"), TaskNotifications.key("http://b.test"))
    }
}
