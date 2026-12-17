package art.treasuregrove.lolicode.mobile

import art.treasuregrove.lolicode.mobile.data.AssistanceHandoff
import org.junit.Assert.*
import org.junit.Test

class AssistanceHandoffTest {
    @Test fun replaysOnlyUnacknowledgedSealedMessagesAndRotatesToken() {
        val window = AssistanceHandoff()
        assertFalse(window.enabled)
        window.enable("a".repeat(43))
        window.record("first")
        window.record("second")
        window.delivered()
        assertEquals(1L, window.received)
        assertEquals(listOf("second"), window.resume("b".repeat(43), 1))
        assertEquals("b".repeat(43), window.credential())
        assertTrue(window.resume("c".repeat(43), 2).isEmpty())
    }

    @Test fun rejectsUnrecoverableGapsInsteadOfBreakingSignalOrder() {
        val window = AssistanceHandoff()
        val token = "t".repeat(43)
        window.enable(token)
        repeat(3) { window.record("x".repeat(25000)) }
        assertTrue(runCatching { window.resume(token, 0) }.isFailure)
        assertTrue(runCatching { window.resume(token, 4) }.isFailure)
        assertEquals(2, window.resume(token, 1).size)
        repeat(129) { window.record("x") }
        assertTrue(runCatching { window.resume(token, 3) }.isFailure)
    }
}
